"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useOptimistic, useRef, useState, useTransition } from "react";
import { acknowledgeAlert } from "@/lib/actions";
import type { Alert } from "@/lib/queries";

// useOptimistic: an acknowledged alert leaves the list the moment you click, before the server answers.
// When the action finishes, React drops the optimistic state and shows the real list from the server. If the
// save failed, the alert is still in that list, so it comes back by itself: rollback with no extra code.
export function AlertInbox({ alerts, total }: { alerts: Alert[]; total: number }) {
  const [optimisticAlerts, removeOptimistic] = useOptimistic(alerts, (current, id: string) =>
    current.filter((a) => a.id !== id),
  );
  const [error, setError] = useState<string>();
  const [simulateFailure, setSimulateFailure] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const router = useRouter();
  const lastRefresh = useRef(0);

  // New ED visits arrive through the live feed. Re-render this page on the server, at most every 2 seconds.
  // In a transition, so the current list stays on screen and interactive while the new one loads.
  useEffect(() => {
    const onAlert = () => {
      if (Date.now() - lastRefresh.current < 2000) return;
      lastRefresh.current = Date.now();
      startRefresh(() => router.refresh());
    };
    window.addEventListener("care-alert", onAlert);
    return () => window.removeEventListener("care-alert", onAlert);
  }, [router]);

  async function acknowledge(form: FormData) {
    const id = String(form.get("id"));
    setError(undefined);
    removeOptimistic(id);
    const result = await acknowledgeAlert(id, simulateFailure);
    if (result.error) setError(result.error);
  }

  return (
    <section className="card">
      <header className="row">
        <h2>
          Unacknowledged alerts ({total - (alerts.length - optimisticAlerts.length)})
          {total > alerts.length && <span className="muted small"> newest {alerts.length} shown</span>}
        </h2>
        {refreshing && <span className="muted small">Updating…</span>}
        <label className="small">
          <input type="checkbox" checked={simulateFailure} onChange={(e) => setSimulateFailure(e.target.checked)} />{" "}
          Simulate save failures
        </label>
      </header>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {optimisticAlerts.length === 0 ? (
        <p className="muted">Nothing to review. New ED visits and admissions appear here as they stream in.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Type</th>
              <th>Patient</th>
              <th>Reason</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {optimisticAlerts.map((a) => (
              <tr key={a.id}>
                <td>{a.start.slice(0, 10)}</td>
                <td>
                  <span className={`badge ${a.kind === "ED visit" ? "ed" : "inpatient"}`}>{a.kind}</span>
                </td>
                <td>
                  <Link href={`/patients/${a.patientId}`}>{a.name}</Link>
                </td>
                <td>{a.reason}</td>
                <td>
                  <form action={acknowledge}>
                    <input type="hidden" name="id" value={a.id} />
                    <button type="submit">Acknowledge</button>
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
