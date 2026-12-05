import Link from "next/link";
import { Suspense } from "react";
import { RiskHistogram, UtilizationChart } from "@/components/charts";
import { getOpenCareGaps, getRisk, getStats, getUtilizationByMonth } from "@/lib/queries";

// The population page. Each section is an async Server Component that queries Postgres itself, wrapped in
// Suspense: the page shell is sent at once and each section streams in when its query finishes, in any order.

export default function PopulationPage() {
  return (
    <>
      <h1>Population</h1>
      <Suspense fallback={<div className="stats skeleton" />}>
        <StatCards />
      </Suspense>
      <div className="grid2">
        <section className="card">
          <h2>ED visits and admissions, last 36 months</h2>
          <Suspense fallback={<div className="skeleton chart" />}>
            <Utilization />
          </Suspense>
        </section>
        <section className="card">
          <h2>Risk score distribution</h2>
          <Suspense fallback={<div className="skeleton chart" />}>
            <RiskDistribution />
          </Suspense>
        </section>
      </div>
      <div className="grid2">
        <section className="card">
          <h2>Highest risk</h2>
          <Suspense fallback={<div className="skeleton table" />}>
            <TopRisk />
          </Suspense>
        </section>
        <section className="card">
          <h2>Open care gaps: latest HbA1c above 7%</h2>
          <Suspense fallback={<div className="skeleton table" />}>
            <CareGaps />
          </Suspense>
        </section>
      </div>
    </>
  );
}

async function StatCards() {
  const s = await getStats();
  const cards = [
    ["Patients", s.patients],
    ["ED visits, 12 months", s.edVisits12m],
    ["Inpatient stays, 12 months", s.inpatient12m],
    ["Open HbA1c gaps", s.openGaps],
  ] as const;
  return (
    <div className="stats">
      {cards.map(([label, value]) => (
        <div key={label} className="card stat">
          <span className="value">{value}</span>
          <span className="muted small">{label}</span>
        </div>
      ))}
      <p className="muted small as-of">As of {s.asOf}, the newest encounter in the data.</p>
    </div>
  );
}

async function Utilization() {
  return <UtilizationChart data={await getUtilizationByMonth()} />;
}

const RISK_HINT = (
  <p className="muted">
    No risk scores yet. In kafka-pipeline run <code>pnpm spark:lake</code> until its first batch, then{" "}
    <code>pnpm spark:risk</code>.
  </p>
);

async function RiskDistribution() {
  const risk = await getRisk();
  return risk ? <RiskHistogram scores={risk.map((r) => r.riskScore)} /> : RISK_HINT;
}

async function TopRisk() {
  const risk = await getRisk();
  if (!risk) return RISK_HINT;
  return (
    <table>
      <thead>
        <tr>
          <th>Patient</th>
          <th>Score</th>
          <th>ED, 12 mo</th>
          <th>Inpatient, 12 mo</th>
          <th>Chronic conditions</th>
          <th>Latest HbA1c</th>
        </tr>
      </thead>
      <tbody>
        {risk.slice(0, 10).map((r) => (
          <tr key={r.id}>
            <td>
              <Link href={`/patients/${r.id}`}>{r.name}</Link>
            </td>
            <td>
              <strong>{r.riskScore}</strong>
            </td>
            <td>{r.edVisits12m}</td>
            <td>{r.inpatientStays12m}</td>
            <td>{r.chronicConditions}</td>
            <td>{r.latestA1c ?? "–"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

async function CareGaps() {
  const gaps = await getOpenCareGaps();
  if (!gaps.length) return <p className="muted">No patient's latest HbA1c is above 7%.</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Patient</th>
          <th>HbA1c</th>
          <th>Measured</th>
        </tr>
      </thead>
      <tbody>
        {gaps.map((g) => (
          <tr key={g.id}>
            <td>
              <Link href={`/patients/${g.id}`}>{g.name}</Link>
            </td>
            <td className="warn">{g.a1c}%</td>
            <td>{g.measured}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
