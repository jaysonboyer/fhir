"use client";

import { use } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { MonthCount, Point, Vitals } from "@/lib/queries";

// Recharts draws in the browser, so charts are Client Components. Their data comes from Server Components.

const ED = "#d9480f";
const INPATIENT = "#5f3dc4";
const LINE = "#1971c2";

export function UtilizationChart({ data }: { data: MonthCount[] }) {
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -20 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} interval={5} />
        <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
        <Tooltip />
        <Legend />
        <Bar dataKey="ed" name="ED visits" stackId="u" fill={ED} />
        <Bar dataKey="inpatient" name="Inpatient" stackId="u" fill={INPATIENT} />
      </BarChart>
    </ResponsiveContainer>
  );
}

export function RiskHistogram({ scores }: { scores: number[] }) {
  const width = 5;
  const max = Math.max(0, ...scores);
  const data = Array.from({ length: Math.floor(max / width) + 1 }, (_, i) => ({
    range: `${i * width}–${i * width + width - 1}`,
    patients: scores.filter((s) => Math.floor(s / width) === i).length,
  }));
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -20 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="range" tick={{ fontSize: 11 }} />
        <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
        <Tooltip />
        <Bar dataKey="patients" name="Patients" fill={LINE} />
      </BarChart>
    </ResponsiveContainer>
  );
}

function Trend({ title, data, unit, limit }: { title: string; data: Point[]; unit: string; limit?: number }) {
  if (!data.length) return <p className="muted small">No {title} results.</p>;
  return (
    <figure>
      <figcaption>
        {title} <span className="muted small">({unit})</span>
      </figcaption>
      <ResponsiveContainer width="100%" height={160}>
        <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: -20 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="date" tick={{ fontSize: 10 }} minTickGap={40} />
          <YAxis domain={["auto", "auto"]} tick={{ fontSize: 10 }} />
          <Tooltip />
          {limit !== undefined && (
            <ReferenceLine y={limit} stroke={ED} strokeDasharray="4 4" label={{ value: `${limit}`, fontSize: 10 }} />
          )}
          <Line type="monotone" dataKey="value" name={title} stroke={LINE} dot={false} />
        </LineChart>
      </ResponsiveContainer>
    </figure>
  );
}

// use(): the patient page starts the vitals query without awaiting it and passes the promise down. The page
// streams to the browser at once; this component suspends (showing the Suspense fallback) until the promise
// resolves, then renders. The query and the rest of the page load in parallel instead of one after the other.
export function VitalsCharts({ vitals }: { vitals: Promise<Vitals> }) {
  const { a1c, bmi, bp } = use(vitals);
  return (
    <div className="trends">
      <Trend title="HbA1c" data={a1c} unit="%" limit={7} />
      <Trend title="BMI" data={bmi} unit="kg/m²" />
      {bp.length ? (
        <figure>
          <figcaption>
            Blood pressure <span className="muted small">(mmHg)</span>
          </figcaption>
          <ResponsiveContainer width="100%" height={160}>
            <LineChart data={bp} margin={{ top: 8, right: 8, bottom: 0, left: -20 }}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="date" tick={{ fontSize: 10 }} minTickGap={40} />
              <YAxis domain={["auto", "auto"]} tick={{ fontSize: 10 }} />
              <Tooltip />
              <ReferenceLine y={130} stroke={ED} strokeDasharray="4 4" />
              <Line type="monotone" dataKey="systolic" name="Systolic" stroke={ED} dot={false} />
              <Line type="monotone" dataKey="diastolic" name="Diastolic" stroke={INPATIENT} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </figure>
      ) : (
        <p className="muted small">No blood pressure results.</p>
      )}
    </div>
  );
}
