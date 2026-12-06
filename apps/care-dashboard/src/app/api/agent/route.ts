import { randomUUID } from "node:crypto";
import { type ChatEvent, type ChatTurn, runChat } from "@/lib/agent/chat";
import { getClinician } from "@/lib/session";

// POST { patientId, history: [{ role, text }] } -> a stream of Server-Sent Events (ChatEvent as JSON).
// POST, not GET, so the browser reads it with fetch() rather than EventSource.

export const dynamic = "force-dynamic";

function parse(body: unknown): { patientId: string; history: ChatTurn[] } | undefined {
  const b = body as { patientId?: unknown; history?: unknown };
  if (typeof b?.patientId !== "string" || !/^[\w-]{1,64}$/.test(b.patientId)) return undefined;
  if (!Array.isArray(b.history) || b.history.length === 0 || b.history.length > 40) return undefined;
  const history = b.history.filter(
    (t): t is ChatTurn =>
      (t?.role === "user" || t?.role === "assistant") && typeof t.text === "string" && t.text.length <= 4000,
  );
  if (history.length !== b.history.length || history[0].role !== "user" || history.at(-1)?.role !== "user") {
    return undefined;
  }
  return { patientId: b.patientId, history };
}

export async function POST(request: Request) {
  const who = await getClinician();
  if (!who) return new Response("Sign in first", { status: 401 });
  const input = parse(await request.json().catch(() => undefined));
  if (!input) return new Response("Bad request", { status: 400 });

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: ChatEvent) => {
        if (!request.signal.aborted) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      try {
        await runChat(
          { runId: randomUUID(), agent: "chat", patientId: input.patientId, actor: who.fhirUser },
          input.history,
          send,
          request.signal,
        );
      } catch (error) {
        send({ type: "error", message: (error as Error).message });
      }
      try {
        controller.close();
      } catch {
        // the browser already went away
      }
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
}
