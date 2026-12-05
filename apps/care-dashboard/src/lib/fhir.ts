// Pure helpers for reading FHIR JSON: shared by server queries, the live feed and the tests.

// biome-ignore lint/suspicious/noExplicitAny: FHIR JSON is read by optional-chained paths; typing every resource is out of scope
export type R = Record<string, any>;

// Synthea appends digits to names so they are unique ("Lorna458 Homenick806"); drop them for display.
export const cleanName = (name: string) => name.replace(/\d+/g, "").trim();

export function patientName(patient: R): string {
  const n = patient.name?.[0];
  return cleanName([n?.given?.[0], n?.family].filter(Boolean).join(" ")) || "Unknown";
}

export function age(birthDate: string, until = new Date()): number {
  const born = new Date(birthDate);
  let years = until.getFullYear() - born.getFullYear();
  const beforeBirthday =
    until.getMonth() < born.getMonth() || (until.getMonth() === born.getMonth() && until.getDate() < born.getDate());
  if (beforeBirthday) years--;
  return years;
}

export const ENCOUNTER_CLASS: Record<string, string> = {
  EMER: "ED visit",
  IMP: "Inpatient",
  AMB: "Ambulatory",
  WELLNESS: "Wellness",
  OUTPATIENT: "Outpatient",
  VR: "Virtual",
  HH: "Home health",
};
export const isAlertClass = (code: string | undefined) => code === "EMER" || code === "IMP";

// The care agent worker announces each task it drafts here; the dashboard's live feed reads it.
export const TASK_TOPIC = "care.tasks";

export type LiveEvent = {
  topic: string;
  patientId: string;
  time: string; // when it happened in the simulation
  summary: string;
  alert: boolean;
};

// One line a care manager could read in a feed.
export function summarize(topic: string, r: R, patientId: string): LiveEvent | undefined {
  if (topic === TASK_TOPIC) {
    // alert: true so the Alerts page refreshes and shows the new proposal
    return {
      topic: "Agent",
      patientId,
      time: r.time,
      summary: `Proposed ${r.priority} task: ${r.summary}`,
      alert: true,
    };
  }
  const type = topic.replace(/^fhir\./, "");
  const base = { topic: type, patientId, alert: false };
  switch (type) {
    case "Encounter":
      return {
        ...base,
        time: r.period?.start,
        summary: `${ENCOUNTER_CLASS[r.class?.code] ?? r.class?.code}: ${r.type?.[0]?.text ?? "visit"}`,
        alert: isAlertClass(r.class?.code),
      };
    case "Observation": {
      const q = r.valueQuantity;
      const value = q ? `: ${Math.round(q.value * 100) / 100} ${q.unit ?? ""}` : "";
      return { ...base, time: r.effectiveDateTime, summary: `${r.code?.text ?? "Observation"}${value}`.trim() };
    }
    case "Condition":
      return {
        ...base,
        time: r.onsetDateTime ?? r.recordedDate,
        summary: `Diagnosed: ${r.code?.text ?? "a condition"}`,
      };
    case "MedicationRequest":
      return {
        ...base,
        time: r.authoredOn,
        // Some MedicationRequests reference a separate Medication resource instead of naming the drug inline.
        summary: `Prescribed: ${r.medicationCodeableConcept?.text ?? r.medicationReference?.display ?? "a medication"}`,
      };
    case "Procedure":
      return {
        ...base,
        time: r.performedPeriod?.start ?? r.performedDateTime,
        summary: `Procedure: ${r.code?.text ?? "a procedure"}`,
      };
    case "Immunization":
      return { ...base, time: r.occurrenceDateTime, summary: `Vaccine: ${r.vaccineCode?.text ?? "a vaccine"}` };
    case "Claim":
      return { ...base, time: r.billablePeriod?.start ?? r.created, summary: `Claim: $${r.total?.value ?? "?"}` };
    case "Patient":
      return { ...base, time: r.birthDate, summary: `New patient: ${patientName(r)}` };
    default:
      return undefined;
  }
}
