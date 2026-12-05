import { createSdkMcpServer, query } from "@anthropic-ai/claude-agent-sdk";
import { patientName } from "../fhir.ts";
import { getPatient } from "../queries.ts";
import { agentOptions, failureMessage, type RunContext, recordUsage, SERVER, type Usage, usageOf } from "./client.ts";
import { CHAT_SYSTEM } from "./prompts.ts";
import { patientTools } from "./tools.ts";

// The patient assistant. The Agent SDK runs the tool-use loop: it calls the model, runs the tools it asks for,
// feeds the results back, and repeats until the model answers. Partial messages stream, so text appears in the
// browser as it is written and each tool call shows as it starts.

export type ChatTurn = { role: "user" | "assistant"; text: string };
export type ChatEvent =
  | { type: "text"; text: string }
  | { type: "tool"; name: string }
  | { type: "done"; usage: Usage; stopReason: string | null }
  | { type: "error"; message: string };

export async function runChat(
  ctx: RunContext,
  history: ChatTurn[],
  send: (event: ChatEvent) => void,
  signal?: AbortSignal, // the browser closed or pressed Stop: stop the run
) {
  const patient = await getPatient(ctx.patientId);
  if (!patient) return send({ type: "error", message: "Patient not found" });

  // One query per question. Earlier turns go in as text; tool results are not replayed, so a follow-up looks the
  // data up again, which keeps the prompt small and always current.
  const earlier = history.slice(0, -1).map((t) => `${t.role === "user" ? "Care manager" : "You"}: ${t.text}`);
  const prompt = [
    `The record open on screen is ${patientName(patient)}'s.`,
    earlier.length ? `The conversation so far:\n\n${earlier.join("\n\n")}` : "",
    `Question: ${history.at(-1)?.text}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const tools = patientTools(ctx);
  const abortController = new AbortController();
  signal?.addEventListener("abort", () => abortController.abort());

  let authError: string | undefined;
  try {
    for await (const message of query({
      prompt,
      options: {
        ...agentOptions(
          createSdkMcpServer({ name: SERVER, tools }),
          tools.map((t) => t.name),
          CHAT_SYSTEM,
        ),
        maxTurns: 10,
        includePartialMessages: true,
        abortController,
      },
    })) {
      if (message.type === "stream_event") {
        const event = message.event;
        if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
          send({ type: "tool", name: event.content_block.name.replace(`mcp__${SERVER}__`, "") });
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          send({ type: "text", text: event.delta.text });
        }
      } else if (message.type === "assistant" && message.error) {
        authError = message.error;
      } else if (message.type === "result") {
        const usage = usageOf(message);
        await recordUsage(ctx, usage, message.subtype === "success" ? message.stop_reason : message.subtype);
        if (message.subtype === "success" && !message.is_error) {
          return send({ type: "done", usage, stopReason: message.stop_reason });
        }
        const details = message.subtype === "success" ? [message.result] : message.errors;
        return send({ type: "error", message: failureMessage(authError, details) });
      }
    }
  } catch (error) {
    if (signal?.aborted) return;
    send({ type: "error", message: failureMessage(authError, [(error as Error).message]) });
  }
}
