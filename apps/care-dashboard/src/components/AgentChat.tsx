"use client";

import { useRef, useState } from "react";
import type { ChatEvent, ChatTurn } from "@/lib/agent/chat";

const TOOL_LABELS: Record<string, string> = {
  get_patient_summary: "Reading the summary and risk score",
  get_conditions: "Checking the problem list",
  get_medications: "Checking medications",
  get_lab_history: "Looking at lab trends",
  get_encounters: "Looking at visits",
  get_immunizations: "Checking immunizations",
  get_care_notes: "Reading care notes",
};

const SUGGESTIONS = [
  "Summarize this patient for a call today.",
  "Why is the risk score what it is?",
  "What happened around the most recent ED visit or admission?",
  "How is their HbA1c trending?",
];

// The patient assistant. The answer streams in over Server-Sent Events from /api/agent, read with fetch()
// because EventSource cannot POST. Tool calls show as status lines while the agent looks things up.
export function AgentChat({ patientId }: { patientId: string }) {
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [streaming, setStreaming] = useState("");
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const [footer, setFooter] = useState<string>();
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController>(null);

  async function ask(question: string) {
    if (!question.trim() || busy) return;
    const history: ChatTurn[] = [...turns, { role: "user", text: question.trim() }];
    setTurns(history);
    setStreaming("");
    setError(undefined);
    setFooter(undefined);
    setBusy(true);
    abort.current = new AbortController();
    let answer = "";
    try {
      const response = await fetch("/api/agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ patientId, history }),
        signal: abort.current.signal,
      });
      if (!response.ok || !response.body) throw new Error(`Request failed: ${response.status}`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          if (!frame.startsWith("data: ")) continue;
          const event: ChatEvent = JSON.parse(frame.slice(6));
          if (event.type === "text") {
            answer += event.text;
            setStreaming(answer);
            setStatus(undefined);
          } else if (event.type === "tool") {
            setStatus(TOOL_LABELS[event.name] ?? event.name);
          } else if (event.type === "error") {
            setError(event.message);
          } else if (event.type === "done") {
            const u = event.usage;
            setFooter(
              `${u.input.toLocaleString()} input tokens (${u.cacheRead.toLocaleString()} from cache) · ${u.output.toLocaleString()} output`,
            );
          }
        }
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      if (answer) setTurns([...history, { role: "assistant", text: answer }]);
      else setTurns(history.slice(0, -1)); // nothing came back: drop the question so it can be asked again
      setStreaming("");
      setStatus(undefined);
      setBusy(false);
    }
  }

  return (
    <section className="card agent">
      <header className="row">
        <h2>Ask about this patient</h2>
        {turns.length > 0 && !busy && (
          <button type="button" className="link small" onClick={() => setTurns([])}>
            New conversation
          </button>
        )}
      </header>
      <ol className="chat">
        {turns.map((t, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: turns are append-only and never reordered
          <li key={i} className={t.role}>
            {t.text}
          </li>
        ))}
        {busy && (
          <li className="assistant">
            {streaming || <span className="muted">{status ?? "Thinking…"}</span>}
            {streaming && status && <span className="muted small"> ({status})</span>}
          </li>
        )}
      </ol>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {turns.length === 0 && !busy && (
        <div className="row">
          {SUGGESTIONS.map((s) => (
            <button key={s} type="button" className="small" onClick={() => ask(s)}>
              {s}
            </button>
          ))}
        </div>
      )}
      <form
        className="row"
        action={(form) => {
          ask(String(form.get("question") ?? ""));
        }}
      >
        <input
          name="question"
          className="grow"
          placeholder="Ask a question about this patient…"
          disabled={busy}
          aria-label="Question"
        />
        {busy ? (
          <button type="button" onClick={() => abort.current?.abort()}>
            Stop
          </button>
        ) : (
          <button type="submit">Ask</button>
        )}
      </form>
      {footer && <p className="muted small">{footer}</p>}
      <p className="muted small">
        Answers come from Claude reading this record through read-only tools. Every lookup is logged.
      </p>
    </section>
  );
}
