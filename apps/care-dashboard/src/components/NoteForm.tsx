"use client";

import { useActionState } from "react";
import { addNote, type NoteState } from "@/lib/actions";

// useActionState: wires a form to a Server Action and keeps what the action returned (a validation error, or a
// count of saves) plus whether it is still running. No onSubmit, no fetch, no loading flag by hand.
// The form resets after each successful save because React resets uncontrolled forms after an action.
export function NoteForm({ patientId }: { patientId: string }) {
  const [state, formAction, pending] = useActionState<NoteState, FormData>(addNote.bind(null, patientId), {});
  return (
    <form action={formAction} className="note-form">
      <label htmlFor="note-text" className="small muted">
        Care manager note
      </label>
      <textarea id="note-text" name="text" rows={3} placeholder="Called patient, scheduled follow-up A1c…" />
      <div className="row">
        <button type="submit" disabled={pending}>
          {pending ? "Saving…" : "Add note"}
        </button>
        {state.error && (
          <span className="error" role="alert">
            {state.error}
          </span>
        )}
        {!state.error && state.saved ? <span className="muted small">Saved.</span> : null}
      </div>
    </form>
  );
}
