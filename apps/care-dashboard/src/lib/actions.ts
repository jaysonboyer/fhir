"use server";

import { revalidatePath } from "next/cache";
import { ensureAppTables, query } from "./db.ts";

// Server Actions: functions the browser calls like local functions. Next turns each into a POST endpoint.
// Everything arriving here is untrusted input from a form, so it is validated before it reaches SQL.

export type AckResult = { error?: string };
export async function acknowledgeAlert(encounterId: string, simulateFailure: boolean): Promise<AckResult> {
  if (typeof encounterId !== "string" || !encounterId) return { error: "Missing encounter id" };
  await new Promise((r) => setTimeout(r, 600)); // a visible delay, so the optimistic update has something to hide
  if (simulateFailure === true) return { error: "Could not save the acknowledgement (simulated). The alert is back." };
  await ensureAppTables();
  await query("insert into care_alert_ack (encounter_id) values ($1) on conflict do nothing", [encounterId]);
  revalidatePath("/alerts");
  return {};
}

export type NoteState = { error?: string; saved?: number };
export async function addNote(patientId: string, previous: NoteState, form: FormData): Promise<NoteState> {
  if (typeof patientId !== "string" || !patientId) return { error: "Missing patient id" };
  const text = String(form.get("text") ?? "").trim();
  if (!text) return { error: "Write something first." };
  if (text.length > 1000) return { error: `Notes are limited to 1000 characters (this one is ${text.length}).` };
  await ensureAppTables();
  await query("insert into care_note (patient_id, text) values ($1, $2)", [patientId, text]);
  revalidatePath(`/patients/${patientId}`);
  return { saved: (previous.saved ?? 0) + 1 };
}

// A care manager's decision on a task the care agent proposed. Only a proposed task can be decided, once.
export async function decideTask(taskId: number, decision: "approved" | "rejected"): Promise<AckResult> {
  if (!Number.isInteger(taskId) || (decision !== "approved" && decision !== "rejected")) {
    return { error: "Invalid decision" };
  }
  await ensureAppTables();
  const rows = await query(
    "update care_task set status = $2, decided_at = now() where id = $1 and status = 'proposed' returning id",
    [taskId, decision],
  );
  revalidatePath("/alerts");
  return rows.length ? {} : { error: "That task was already decided." };
}
