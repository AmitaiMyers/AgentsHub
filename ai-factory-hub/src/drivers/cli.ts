import { parseJson } from "../core/contracts.ts";
import { childEnv, runProcess } from "../core/process.ts";
import type { CliConnector } from "../core/registry.ts";
import { failed, type DriverOutcome } from "./outcome.ts";

export interface CliCall {
  prompt: string;
  cwd: string;
  hubRoot: string;
  hubMcpUrl: string;
  /** Lets this session call the hub's guarded tools through /mcp. */
  hubMcpToken: string;
  onLine: (line: string) => void;
}

const RATE_LIMIT = /rate.?limit|usage limit|hit your limit|limit reached|too many requests|quota (?:exceeded|exhausted)|\b429\b/i;

type JsonEvent = Record<string, unknown>;

/** Spawns the unmodified CLI binary, streams its NDJSON, and turns the exit into an outcome. */
export async function runCliAgent(connector: CliConnector, call: CliCall): Promise<DriverOutcome> {
  const usesStdin = !connector.command.some((arg) => arg.includes("{{prompt}}"));
  const variables: Record<string, string> = {
    "{{prompt}}": call.prompt,
    "{{hub_root}}": call.hubRoot,
    "{{hub_mcp_url}}": call.hubMcpUrl,
  };
  const command = connector.command.map((arg) => arg.replace(/\{\{\w+\}\}/g, (name) => variables[name] ?? name));
  const result = await runProcess({
    command,
    cwd: call.cwd,
    env: {
      ...childEnv(connector.env_passthrough),
      HUB_ROOT: call.hubRoot,
      HUB_SANDBOX: call.cwd,
      HUB_MCP_URL: call.hubMcpUrl,
      HUB_MCP_TOKEN: call.hubMcpToken,
    },
    ...(usesStdin ? { stdin: call.prompt } : {}),
    timeoutMs: connector.timeout_minutes * 60_000,
    onLine: call.onLine,
  });

  const events = result.stdout.split("\n").map(parseJson).filter((event) => event !== undefined) as JsonEvent[];
  const errors = [result.stderr, ...events.flatMap(errorTexts)].join("\n").trim();
  // Only error channels are inspected: ordinary work may legitimately talk about rate limits.
  if (result.code !== 0 || events.some(isFailureEvent)) {
    if (RATE_LIMIT.test(errors))
      return { status: "RATE_LIMITED", cooldownMinutes: cooldownFrom(events, Date.now()), detail: errors.slice(0, 2000) };
    return failed(result.failure ?? `${connector.id} exited with code ${result.code}: ${errors}`);
  }
  const text = finalText(events) ?? result.stdout.trim();
  return text === "" ? failed(`${connector.id} produced no output`) : { status: "OK", text, costUsd: 0 };
}

function isFailureEvent(event: JsonEvent): boolean {
  return event["is_error"] === true || event["type"] === "turn.failed";
}

function errorTexts(event: JsonEvent): string[] {
  if (event["is_error"] === true) return [String(event["result"] ?? event["subtype"])];
  if (event["type"] === "turn.failed" || event["type"] === "error") return [JSON.stringify(event)];
  return [];
}

/** Final answer of Claude Code ("result"), Codex ("item.completed" agent messages) or a generic NDJSON agent. */
function finalText(events: readonly JsonEvent[]): string | null {
  for (const event of events.toReversed()) {
    if (event["type"] === "result" && typeof event["result"] === "string") return event["result"];
    const item = event["item"] as JsonEvent | undefined;
    if (event["type"] === "item.completed" && item?.["type"] === "agent_message") return String(item["text"]);
    if (event["type"] === undefined) {
      const generic = event["result"] ?? event["output"] ?? event["text"] ?? event["response"];
      if (typeof generic === "string") return generic;
    }
  }
  return null;
}

/** Reads the reset time Claude Code reports in its rate_limit_event (epoch seconds). */
function cooldownFrom(events: readonly JsonEvent[], now: number): number | null {
  const resets = events
    .filter((event) => event["type"] === "rate_limit_event")
    .map((event) => (event["rate_limit_info"] as JsonEvent | undefined)?.["resetsAt"])
    .filter((value): value is number => typeof value === "number")
    .map((seconds) => (seconds * 1000 - now) / 60_000)
    .filter((minutes) => minutes > 0);
  return resets.length === 0 ? null : Math.ceil(Math.max(...resets));
}
