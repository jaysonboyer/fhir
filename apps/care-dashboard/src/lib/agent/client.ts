import type { McpSdkServerConfigWithInstance, Options, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { ensureAppTables, query } from "../db.ts";

// Shared by both agents: the chat assistant (in the Next.js server) and the care-task worker (its own process).
//
// DEMO ONLY: these agents run through the Claude Agent SDK, which drives the Claude Code CLI and uses its sign-in
// (`claude` then /login). That account is a personal subscription with no BAA, so it is not HIPAA compliant: fine
// for Synthea's synthetic patients, never for real PHI. Production would use the Anthropic API SDK (@anthropic-ai/sdk)
// with an API key under a BAA and zero data retention; see "Which SDK, and why" in the README.

export const MODEL = "claude-opus-5-5";
export const SERVER = "patient"; // the in-process MCP server; its tools reach the model as mcp__patient__<name>

// Options every run shares. The point is isolation: this is the CLI underneath, so without these lines the agent
// would load the developer's own ~/.claude settings, CLAUDE.md, plugins, hooks and MCP servers, and have Bash,
// Read and Edit on this machine.
export function agentOptions(
  server: McpSdkServerConfigWithInstance,
  toolNames: string[],
  systemPrompt: string,
): Options {
  return {
    model: MODEL,
    systemPrompt, // replaces Claude Code's own system prompt
    effort: "medium",
    tools: [], // no built-in tools: no shell, no files, no web
    mcpServers: { [SERVER]: server },
    strictMcpConfig: true, // only the server above, none from the user's config
    allowedTools: toolNames.map((name) => `mcp__${SERVER}__${name}`), // run these without asking; nothing else exists
    settingSources: [], // no user, project or local settings, so no CLAUDE.md, hooks or plugins
    persistSession: false, // keep patient data out of ~/.claude/projects transcripts
  };
}

// actor: the signed-in clinician's fhirUser the run acts for; the Kafka-triggered worker acts for no one.
export type RunContext = { runId: string; agent: "chat" | "care-task"; patientId: string; actor?: string };

// Every tool call, with its input: who looked at which patient's data, through which tool, when.
export async function audit(ctx: RunContext, tool: string, input: unknown) {
  await ensureAppTables();
  await query(
    "insert into agent_audit (run_id, agent, patient_id, tool, input, actor) values ($1, $2, $3, $4, $5, $6)",
    [ctx.runId, ctx.agent, ctx.patientId, tool, JSON.stringify(input ?? {}), ctx.actor ?? null],
  );
}

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

// The result message carries the whole run's tokens, summed over every model call.
export function usageOf(result: SDKResultMessage): Usage {
  return Object.values(result.modelUsage).reduce(
    (total, m) => ({
      input: total.input + m.inputTokens,
      output: total.output + m.outputTokens,
      cacheRead: total.cacheRead + m.cacheReadInputTokens,
      cacheWrite: total.cacheWrite + m.cacheCreationInputTokens,
    }),
    emptyUsage(),
  );
}

export async function recordUsage(ctx: RunContext, usage: Usage, stopReason: string | null) {
  await ensureAppTables();
  await query(
    `insert into agent_usage (run_id, agent, patient_id, model, input_tokens, output_tokens, cache_read_tokens,
       cache_write_tokens, stop_reason) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      ctx.runId,
      ctx.agent,
      ctx.patientId,
      MODEL,
      usage.input,
      usage.output,
      usage.cacheRead,
      usage.cacheWrite,
      stopReason,
    ],
  );
}

// What the browser or the log shows when a run ends without an answer.
export function failureMessage(error: string | undefined, details: string[] = []): string {
  if (error === "authentication_failed" || error === "oauth_org_not_allowed") {
    return "Claude Code is not signed in. Run `claude`, then /login, and try again.";
  }
  if (error === "rate_limit") return "Your Claude plan's usage limit was reached. Try again later.";
  return details.join("; ") || error || "The agent stopped without an answer.";
}
