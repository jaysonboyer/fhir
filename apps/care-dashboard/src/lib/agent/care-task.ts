import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { ENCOUNTER_CLASS, type R } from "../fhir.ts";
import {
  agentOptions,
  audit,
  emptyUsage,
  failureMessage,
  type RunContext,
  recordUsage,
  SERVER,
  type Usage,
  usageOf,
} from "./client.ts";
import { CARE_TASK_SYSTEM } from "./prompts.ts";
import { patientTools } from "./tools.ts";

// The event-driven agent: given a new ED visit or admission, review the patient's record and propose one
// follow-up task. It proposes only: the draft_care_task tool captures the task in memory, and the caller
// stores it as "proposed" for a care manager to approve or reject. Nothing reaches a patient without a person.

export const CareTask = z.object({
  priority: z.enum(["urgent", "high", "routine"]),
  summary: z.string().max(300).describe("One sentence: what to do and by when"),
  actions: z.array(z.string().max(200)).min(1).max(5).describe("Concrete steps for the care manager"),
  rationale: z.string().max(800).describe("Why, citing dated facts from the record"),
});
export type CareTask = z.infer<typeof CareTask>;

export async function draftCareTask(
  ctx: RunContext,
  encounter: R,
): Promise<{ task?: CareTask; usage: Usage; stopReason: string | null }> {
  let task: CareTask | undefined;
  const draftTool = tool(
    "draft_care_task",
    "Propose the follow-up task. Call exactly once, after reviewing the record.",
    CareTask.shape,
    async (input) => {
      await audit(ctx, "draft_care_task", input);
      task = input;
      return { content: [{ type: "text", text: "Saved as a proposal for a care manager to review." }] };
    },
  );
  const tools = [...patientTools(ctx), draftTool];

  const kind = ENCOUNTER_CLASS[encounter.class?.code] ?? encounter.class?.code;
  let usage = emptyUsage();
  let stopReason: string | null = null;
  let authError: string | undefined;
  for await (const message of query({
    prompt: `New ${kind} on ${encounter.period?.start}. Recorded reason: "${encounter.type?.[0]?.text ?? "not recorded"}". Review the record and draft the follow-up task.`,
    options: {
      ...agentOptions(
        createSdkMcpServer({ name: SERVER, tools }),
        tools.map((t) => t.name),
        CARE_TASK_SYSTEM,
      ),
      maxTurns: 12, // a runaway loop stops here instead of spending without limit
    },
  })) {
    if (message.type === "assistant" && message.error) authError = message.error;
    if (message.type === "result") {
      usage = usageOf(message);
      stopReason = message.subtype === "success" ? message.stop_reason : message.subtype;
      if (message.is_error && !task) {
        await recordUsage(ctx, usage, stopReason);
        const details = message.subtype === "success" ? [message.result] : message.errors;
        throw new Error(failureMessage(authError, details));
      }
    }
  }
  await recordUsage(ctx, usage, task ? stopReason : "no-task");
  return { task, usage, stopReason };
}
