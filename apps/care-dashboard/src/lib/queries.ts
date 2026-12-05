import { cache } from "react";
import { ensureAppTables, query, tableExists } from "./db.ts";
import { age, cleanName, ENCOUNTER_CLASS, type R } from "./fhir.ts";

// Every read the pages make, in SQL over fhir_resource (one jsonb row per FHIR resource).
// Server Components call these directly; there is no API layer in between.

const NAME = `concat_ws(' ', p.body->'name'->0->'given'->>0, p.body->'name'->0->>'family')`;
const A1C = `body->'code'->'coding' @> '[{"code": "4548-4"}]'`;
// "As of" is the newest encounter, not today, so the numbers do not change with the day you look.
const AS_OF = `(select max((body->'period'->>'start')::timestamptz) from fhir_resource where type = 'Encounter')`;

export type Stats = { patients: number; edVisits12m: number; inpatient12m: number; openGaps: number; asOf: string };
export async function getStats(): Promise<Stats> {
  const [row] = await query<Stats>(`
    with enc as (
      select body->'class'->>'code' as class, (body->'period'->>'start')::timestamptz as t
      from fhir_resource where type = 'Encounter'
    ), latest_a1c as (
      select distinct on (patient_id) (body->'valueQuantity'->>'value')::float as value
      from fhir_resource where type = 'Observation' and ${A1C}
      order by patient_id, body->>'effectiveDateTime' desc
    )
    select
      (select count(*) from fhir_resource where type = 'Patient')::int as patients,
      (select count(*) from enc where class = 'EMER' and t > ${AS_OF} - interval '12 months')::int as "edVisits12m",
      (select count(*) from enc where class = 'IMP' and t > ${AS_OF} - interval '12 months')::int as "inpatient12m",
      (select count(*) from latest_a1c where value > 7)::int as "openGaps",
      ${AS_OF}::date::text as "asOf"`);
  return row;
}

export type MonthCount = { month: string; ed: number; inpatient: number };
export async function getUtilizationByMonth(): Promise<MonthCount[]> {
  return query<MonthCount>(`
    with enc as (
      select date_trunc('month', (body->'period'->>'start')::timestamptz) as m, body->'class'->>'code' as class
      from fhir_resource where type = 'Encounter'
    )
    select to_char(months.m, 'YYYY-MM') as month,
      count(enc.m) filter (where enc.class = 'EMER')::int as ed,
      count(enc.m) filter (where enc.class = 'IMP')::int as inpatient
    from generate_series(date_trunc('month', ${AS_OF}) - interval '35 months', ${AS_OF}, interval '1 month') as months(m)
    left join enc on enc.m = months.m
    group by months.m order by months.m`);
}

export type RiskRow = {
  id: string;
  name: string;
  birthDate: string;
  riskScore: number;
  edVisits12m: number;
  inpatientStays12m: number;
  chronicConditions: number;
  latestA1c: number | null;
};
// patient_risk exists only after `pnpm spark:risk` in kafka-pipeline; callers show a hint when this is null.
// cache(): the population page asks for this twice (histogram and table); within one request it runs once.
export const getRisk = cache(async (): Promise<RiskRow[] | null> => {
  if (!(await tableExists("patient_risk"))) return null;
  const rows = await query<RiskRow>(`
    select patient_id as id, name, birth_date as "birthDate", risk_score::int as "riskScore",
      ed_visits_12m::int as "edVisits12m", inpatient_stays_12m::int as "inpatientStays12m",
      chronic_conditions::int as "chronicConditions", latest_a1c as "latestA1c"
    from patient_risk r
    -- a care team cannot reach out to a patient who has died; Synthea's population includes them
    where not exists (select 1 from fhir_resource p where p.type = 'Patient' and p.id = r.patient_id and p.body ? 'deceasedDateTime')
    order by risk_score desc`);
  return rows.map((r) => ({ ...r, name: cleanName(r.name) }));
});

export type CareGap = { id: string; name: string; a1c: number; measured: string };
export async function getOpenCareGaps(): Promise<CareGap[]> {
  const rows = await query<CareGap>(`
    with latest as (
      select distinct on (patient_id) patient_id, (body->'valueQuantity'->>'value')::float as a1c,
        (body->>'effectiveDateTime')::date::text as measured
      from fhir_resource where type = 'Observation' and ${A1C}
      order by patient_id, body->>'effectiveDateTime' desc
    )
    select l.patient_id as id, ${NAME} as name, l.a1c, l.measured
    from latest l join fhir_resource p on p.type = 'Patient' and p.id = l.patient_id
    where l.a1c > 7 order by l.a1c desc`);
  return rows.map((r) => ({ ...r, name: cleanName(r.name) }));
}

export type PatientRow = {
  id: string;
  name: string;
  gender: string;
  age: number;
  deceased: boolean;
  city: string;
  riskScore: number | null;
};
export async function listPatients(): Promise<PatientRow[]> {
  const hasRisk = await tableExists("patient_risk");
  const rows = await query<Omit<PatientRow, "age"> & { birthDate: string; deceasedAt: string | null }>(`
    select p.id, ${NAME} as name, p.body->>'gender' as gender, p.body->>'birthDate' as "birthDate",
      p.body->>'deceasedDateTime' as "deceasedAt", p.body->'address'->0->>'city' as city,
      ${hasRisk ? "r.risk_score::int" : "null::int"} as "riskScore"
    from fhir_resource p ${hasRisk ? "left join patient_risk r on r.patient_id = p.id" : ""}
    where p.type = 'Patient'`);
  return rows.map(({ birthDate, deceasedAt, ...r }) => ({
    ...r,
    name: cleanName(r.name),
    age: age(birthDate, deceasedAt ? new Date(deceasedAt) : undefined),
    deceased: deceasedAt != null,
  }));
}

// cache(): generateMetadata and the page both need the patient; one query per request.
export const getPatient = cache(async (id: string): Promise<R | undefined> => {
  const [row] = await query<{ body: R }>("select body from fhir_resource where type = 'Patient' and id = $1", [id]);
  return row?.body;
});

export async function getPatientRisk(id: string): Promise<RiskRow | undefined> {
  return (await getRisk())?.find((r) => r.id === id);
}

export type EncounterRow = {
  id: string;
  start: string;
  end: string | null;
  kind: string;
  alert: boolean;
  reason: string;
  body: R;
};
export async function getEncounters(patientId: string): Promise<EncounterRow[]> {
  const rows = await query<{ id: string; body: R }>(
    `select id, body from fhir_resource where type = 'Encounter' and patient_id = $1
     order by body->'period'->>'start' desc limit 100`,
    [patientId],
  );
  return rows.map(({ id, body }) => ({
    id,
    start: body.period?.start,
    end: body.period?.end ?? null,
    kind: ENCOUNTER_CLASS[body.class?.code] ?? body.class?.code,
    alert: body.class?.code === "EMER" || body.class?.code === "IMP",
    reason: body.reasonCode?.[0]?.coding?.[0]?.display ?? body.type?.[0]?.text ?? "",
    body,
  }));
}

export type ConditionRow = { name: string; onset: string; resolved: string | null };
export async function getConditions(patientId: string): Promise<ConditionRow[]> {
  return query<ConditionRow>(
    `select distinct on (body->'code'->>'text') body->'code'->>'text' as name,
       (coalesce(body->>'onsetDateTime', body->>'recordedDate'))::date::text as onset,
       (body->>'abatementDateTime')::date::text as resolved
     from fhir_resource where type = 'Condition' and patient_id = $1
     order by body->'code'->>'text', body->>'onsetDateTime' desc`,
    [patientId],
  ).then((rows) =>
    rows.sort((a, b) => Number(a.resolved != null) - Number(b.resolved != null) || b.onset.localeCompare(a.onset)),
  );
}

export type MedicationRow = { name: string; status: string; authored: string };
export async function getMedications(patientId: string): Promise<MedicationRow[]> {
  return query<MedicationRow>(
    `select distinct on (body->'medicationCodeableConcept'->>'text') body->'medicationCodeableConcept'->>'text' as name,
       body->>'status' as status, (body->>'authoredOn')::date::text as authored
     from fhir_resource where type = 'MedicationRequest' and patient_id = $1
       and body->'medicationCodeableConcept'->>'text' is not null -- the rest name the drug in a Medication resource the pipeline does not stream
     order by body->'medicationCodeableConcept'->>'text', body->>'authoredOn' desc`,
    [patientId],
  ).then((rows) =>
    rows.sort(
      (a, b) => Number(b.status === "active") - Number(a.status === "active") || b.authored.localeCompare(a.authored),
    ),
  );
}

export type ImmunizationRow = { name: string; date: string };
export async function getImmunizations(patientId: string): Promise<ImmunizationRow[]> {
  return query<ImmunizationRow>(
    `select body->'vaccineCode'->>'text' as name, (body->>'occurrenceDateTime')::date::text as date
     from fhir_resource where type = 'Immunization' and patient_id = $1 order by date desc limit 30`,
    [patientId],
  );
}

export type Point = { date: string; value: number };
export type BpPoint = { date: string; systolic: number; diastolic: number };
export type Vitals = { a1c: Point[]; bmi: Point[]; bp: BpPoint[] };
const LOINC = { a1c: "4548-4", bmi: "39156-5", bp: "85354-9", systolic: "8480-6", diastolic: "8462-4" };
export async function getVitals(patientId: string): Promise<Vitals> {
  const rows = await query<{
    code: string;
    date: string;
    value: number | null;
    systolic: number | null;
    diastolic: number | null;
  }>(
    `select body->'code'->'coding'->0->>'code' as code, (body->>'effectiveDateTime')::date::text as date,
       (body->'valueQuantity'->>'value')::float as value,
       (select (c->'valueQuantity'->>'value')::float from jsonb_array_elements(body->'component') c
        where c->'code'->'coding'->0->>'code' = '${LOINC.systolic}') as systolic,
       (select (c->'valueQuantity'->>'value')::float from jsonb_array_elements(body->'component') c
        where c->'code'->'coding'->0->>'code' = '${LOINC.diastolic}') as diastolic
     from fhir_resource where type = 'Observation' and patient_id = $1
       and body->'code'->'coding'->0->>'code' in ('${LOINC.a1c}', '${LOINC.bmi}', '${LOINC.bp}')
     order by date`,
    [patientId],
  );
  const series = (code: string) =>
    rows
      .filter((r) => r.code === code && r.value != null)
      .map((r) => ({ date: r.date, value: Math.round((r.value ?? 0) * 10) / 10 }));
  return {
    a1c: series(LOINC.a1c),
    bmi: series(LOINC.bmi),
    bp: rows
      .filter((r) => r.code === LOINC.bp && r.systolic != null && r.diastolic != null)
      .map((r) => ({ date: r.date, systolic: Math.round(r.systolic ?? 0), diastolic: Math.round(r.diastolic ?? 0) })),
  };
}

export type Note = { id: number; text: string; createdAt: string };
export async function getNotes(patientId: string): Promise<Note[]> {
  await ensureAppTables();
  return query<Note>(
    `select id, text, to_char(created_at, 'YYYY-MM-DD HH24:MI') as "createdAt" from care_note
     where patient_id = $1 order by created_at desc`,
    [patientId],
  );
}

export type Alert = { id: string; patientId: string; name: string; start: string; kind: string; reason: string };
export async function getUnacknowledgedAlerts(): Promise<{ alerts: Alert[]; total: number; acknowledged: number }> {
  await ensureAppTables();
  const alerts = await query<Alert>(`
    select e.id, e.patient_id as "patientId", ${NAME} as name, e.body->'period'->>'start' as start,
      e.body->'class'->>'code' as kind, coalesce(e.body->'type'->0->>'text', '') as reason
    from fhir_resource e
    join fhir_resource p on p.type = 'Patient' and p.id = e.patient_id
    left join care_alert_ack a on a.encounter_id = e.id
    where e.type = 'Encounter' and e.body->'class'->>'code' in ('EMER', 'IMP') and a.encounter_id is null
    order by start desc limit 50`);
  const [{ total, acknowledged }] = await query<{ total: number; acknowledged: number }>(`
    select count(*) filter (where a.encounter_id is null)::int as total, count(a.encounter_id)::int as acknowledged
    from fhir_resource e left join care_alert_ack a on a.encounter_id = e.id
    where e.type = 'Encounter' and e.body->'class'->>'code' in ('EMER', 'IMP')`);
  return {
    total,
    alerts: alerts.map((a) => ({ ...a, name: cleanName(a.name), kind: ENCOUNTER_CLASS[a.kind] ?? a.kind })),
    acknowledged,
  };
}

export type ProposedTask = {
  id: number;
  patientId: string;
  name: string;
  priority: "urgent" | "high" | "routine";
  summary: string;
  actions: string[];
  rationale: string;
  encounterStart: string;
  createdAt: string;
};
export async function getProposedTasks(): Promise<ProposedTask[]> {
  await ensureAppTables();
  const rows = await query<ProposedTask>(`
    select t.id, t.patient_id as "patientId", ${NAME} as name, t.priority, t.summary, t.actions, t.rationale,
      e.body->'period'->>'start' as "encounterStart", to_char(t.created_at, 'YYYY-MM-DD HH24:MI') as "createdAt"
    from care_task t
    join fhir_resource p on p.type = 'Patient' and p.id = t.patient_id
    left join fhir_resource e on e.type = 'Encounter' and e.id = t.encounter_id
    where t.status = 'proposed'
    order by case t.priority when 'urgent' then 0 when 'high' then 1 else 2 end, t.created_at desc`);
  return rows.map((r) => ({ ...r, name: cleanName(r.name) }));
}
