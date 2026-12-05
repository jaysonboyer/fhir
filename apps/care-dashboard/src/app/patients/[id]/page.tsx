import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { AgentChat } from "@/components/AgentChat";
import { VitalsCharts } from "@/components/charts";
import { NoteForm } from "@/components/NoteForm";
import { age, patientName } from "@/lib/fhir";
import {
  getConditions,
  getEncounters,
  getImmunizations,
  getMedications,
  getNotes,
  getPatient,
  getPatientRisk,
  getVitals,
} from "@/lib/queries";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const patient = await getPatient((await params).id);
  return { title: patient ? `${patientName(patient)} · Care dashboard` : "Patient not found" };
}

// The patient record. The header waits for the Patient resource (the page is useless without it); every other
// section streams in on its own. Vitals show the other pattern: the query starts here, unawaited, and the
// promise goes to a Client Component that reads it with use().
export default async function PatientPage({ params }: Props) {
  const { id } = await params;
  const patient = await getPatient(id);
  if (!patient) notFound();
  const vitals = getVitals(id); // not awaited

  const deceased = patient.deceasedDateTime as string | undefined;
  const address = patient.address?.[0];
  return (
    <>
      <section className="card patient-header">
        <div>
          <h1>{patientName(patient)}</h1>
          <p className="muted">
            {patient.gender},{" "}
            {deceased
              ? `died ${deceased.slice(0, 10)} aged ${age(patient.birthDate, new Date(deceased))}`
              : `${age(patient.birthDate)} years`}{" "}
            · born {patient.birthDate} · {address?.city}, {address?.state}
          </p>
        </div>
        <Suspense fallback={null}>
          <RiskBadge id={id} />
        </Suspense>
        <details className="raw">
          <summary>Patient FHIR resource</summary>
          <pre>{JSON.stringify(patient, null, 2)}</pre>
        </details>
      </section>

      <AgentChat patientId={id} />

      <section className="card">
        <h2>Trends</h2>
        <Suspense fallback={<div className="skeleton chart" />}>
          <VitalsCharts vitals={vitals} />
        </Suspense>
      </section>

      <div className="grid2">
        <section className="card">
          <h2>Problem list</h2>
          <Suspense fallback={<div className="skeleton table" />}>
            <Conditions id={id} />
          </Suspense>
        </section>
        <section className="card">
          <h2>Medications</h2>
          <Suspense fallback={<div className="skeleton table" />}>
            <Medications id={id} />
          </Suspense>
        </section>
      </div>

      <div className="grid2">
        <section className="card">
          <h2>Encounters</h2>
          <Suspense fallback={<div className="skeleton table" />}>
            <Timeline id={id} />
          </Suspense>
        </section>
        <div>
          <section className="card">
            <h2>Care notes</h2>
            <NoteForm patientId={id} />
            <Suspense fallback={null}>
              <Notes id={id} />
            </Suspense>
          </section>
          <section className="card">
            <h2>Immunizations</h2>
            <Suspense fallback={<div className="skeleton table" />}>
              <Immunizations id={id} />
            </Suspense>
          </section>
        </div>
      </div>
    </>
  );
}

async function RiskBadge({ id }: { id: string }) {
  const risk = await getPatientRisk(id);
  if (!risk) return null;
  return (
    <div className="risk">
      <span className="value">{risk.riskScore}</span>
      <span className="muted small">risk score</span>
      <span className="small">
        {risk.edVisits12m} ED · {risk.inpatientStays12m} inpatient · {risk.chronicConditions} chronic
        {risk.latestA1c ? ` · A1c ${risk.latestA1c}%` : ""}
      </span>
    </div>
  );
}

async function Conditions({ id }: { id: string }) {
  const rows = await getConditions(id);
  if (!rows.length) return <p className="muted">None recorded.</p>;
  return (
    <ul className="list">
      {rows.map((c) => (
        <li key={c.name} className={c.resolved ? "muted" : undefined}>
          {c.name}
          <span className="small muted">
            {" "}
            since {c.onset}
            {c.resolved ? `, resolved ${c.resolved}` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

async function Medications({ id }: { id: string }) {
  const rows = await getMedications(id);
  if (!rows.length) return <p className="muted">None recorded.</p>;
  return (
    <ul className="list">
      {rows.map((m) => (
        <li key={m.name} className={m.status === "active" ? undefined : "muted"}>
          {m.name}
          <span className="small muted">
            {" "}
            {m.status}, {m.authored}
          </span>
        </li>
      ))}
    </ul>
  );
}

async function Timeline({ id }: { id: string }) {
  const rows = await getEncounters(id);
  if (!rows.length) return <p className="muted">No encounters.</p>;
  return (
    <ol className="timeline">
      {rows.map((e) => (
        <li key={e.id} className={e.alert ? "alert" : undefined}>
          <span className="date">{e.start.slice(0, 10)}</span>
          <span className={`badge ${e.alert ? (e.kind === "ED visit" ? "ed" : "inpatient") : ""}`}>{e.kind}</span>
          <details>
            <summary>{e.reason || "Visit"}</summary>
            <pre>{JSON.stringify(e.body, null, 2)}</pre>
          </details>
        </li>
      ))}
    </ol>
  );
}

async function Notes({ id }: { id: string }) {
  const notes = await getNotes(id);
  return (
    <ul className="list">
      {notes.map((n) => (
        <li key={n.id}>
          {n.text} <span className="small muted">{n.createdAt}</span>
        </li>
      ))}
    </ul>
  );
}

async function Immunizations({ id }: { id: string }) {
  const rows = await getImmunizations(id);
  if (!rows.length) return <p className="muted">None recorded.</p>;
  return (
    <ul className="list">
      {rows.map((i) => (
        <li key={`${i.name}-${i.date}`}>
          {i.name} <span className="small muted">{i.date}</span>
        </li>
      ))}
    </ul>
  );
}
