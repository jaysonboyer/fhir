"use client";

import Link from "next/link";
import { useOptimistic, useState } from "react";
import { decideTask } from "@/lib/actions";
import type { ProposedTask } from "@/lib/queries";

// Tasks the care agent proposed, waiting for a person. Approve or reject; the row leaves at once
// (useOptimistic) and comes back if the save fails, the same pattern as the alert inbox.
export function CareTasks({ tasks }: { tasks: ProposedTask[] }) {
  const [optimisticTasks, removeOptimistic] = useOptimistic(tasks, (current, id: number) =>
    current.filter((t) => t.id !== id),
  );
  const [error, setError] = useState<string>();

  async function decide(form: FormData) {
    const id = Number(form.get("id"));
    const decision = form.get("decision") === "approved" ? "approved" : "rejected";
    setError(undefined);
    removeOptimistic(id);
    const result = await decideTask(id, decision);
    if (result.error) setError(result.error);
  }

  return (
    <section className="card">
      <h2>Proposed by the care agent ({optimisticTasks.length})</h2>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {optimisticTasks.length === 0 ? (
        <p className="muted">
          Nothing waiting. Run <code>pnpm care-agent</code>, then replay with <code>pnpm produce</code> in
          kafka-pipeline: each recent ED visit or admission gets a proposed follow-up task here.
        </p>
      ) : (
        <ul className="tasks">
          {optimisticTasks.map((t) => (
            <li key={t.id}>
              <div className="row">
                <span className={`badge priority-${t.priority}`}>{t.priority}</span>
                <Link href={`/patients/${t.patientId}`}>{t.name}</Link>
                <span className="muted small">after the visit on {t.encounterStart?.slice(0, 10)}</span>
              </div>
              <p>
                <strong>{t.summary}</strong>
              </p>
              <ul>
                {t.actions.map((a) => (
                  <li key={a}>{a}</li>
                ))}
              </ul>
              <details>
                <summary className="small">Why</summary>
                <p className="small">{t.rationale}</p>
              </details>
              <form action={decide} className="row">
                <input type="hidden" name="id" value={t.id} />
                <button type="submit" name="decision" value="approved">
                  Approve
                </button>
                <button type="submit" name="decision" value="rejected">
                  Reject
                </button>
                <span className="muted small">
                  Drafted {t.createdAt} by Claude; nothing happens until a person approves.
                </span>
              </form>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
