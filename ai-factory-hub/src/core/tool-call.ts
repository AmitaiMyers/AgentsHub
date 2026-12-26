import * as restate from "@restatedev/restate-sdk";
import { errorMessage } from "../drivers/outcome.ts";
import type { ToolInfo, ToolResult } from "../drivers/tools.ts";
import { passGuardrail } from "./approvals.ts";
import type { Hub } from "./hub.ts";
import type { ToolConnector } from "./registry.ts";

export interface ToolCallInput {
  agentId: string;
  /** "<connector id>.<tool name>", for example "mcp_github.create_issue". */
  tool: string;
  args: Record<string, unknown>;
}

/** A guarded outbound tool call. ASK_FIRST calls stay suspended until the founder decides. */
export function createToolCallWorkflow(hub: Hub) {
  return restate.workflow({
    name: "ToolCall",
    options: LONG_CALL_OPTIONS,
    handlers: {
      run: async (ctx: restate.WorkflowContext, input: ToolCallInput): Promise<ToolResult> => {
        const refusal = await passGuardrail(ctx, hub, {
          tool: input.tool, args: input.args, runId: null, title: `${input.agentId} wants to call ${input.tool}`,
        });
        if (refusal !== null) return { isError: true, text: refusal };
        return ctx.run("call-tool", async () => {
          // Retrying could repeat a side effect, so an exception becomes the tool's error result.
          const result = await callTool(hub, input).catch((error: unknown) => ({ isError: true, text: errorMessage(error) }));
          hub.store.audit({ event: result.isError ? "TOOL_ERROR" : "TOOL_CALL", connectorId: input.agentId, detail: { tool: input.tool } });
          return { isError: result.isError, text: hub.vault.redact(result.text) };
        });
      },
    },
  });
}
export type ToolCallWorkflow = ReturnType<typeof createToolCallWorkflow>;

const LONG_CALL_OPTIONS = { inactivityTimeout: { minutes: 1 }, abortTimeout: { minutes: 30 } } as const;

async function callTool(hub: Hub, input: ToolCallInput): Promise<ToolResult> {
  const separator = input.tool.indexOf(".");
  const connector = hub.registry.requireConnector(input.tool.slice(0, separator));
  if (connector.driver !== "mcp_client") return { isError: true, text: `'${connector.id}' is not a tool source` };
  return hub.tools.call(connector, input.tool.slice(separator + 1), input.args);
}

/** Lists tools of every configured source. A source that is down is reported instead of hiding the others. */
export async function listTools(hub: Hub): Promise<{ tools: (ToolInfo & { bucket: string })[]; unavailable: string[] }> {
  const sources = hub.registry.current().connectors.filter((c): c is ToolConnector => c.driver === "mcp_client");
  const results = await Promise.all(
    sources.map(async (source) => {
      const missing = hub.missingSetup(source);
      if (missing.length > 0) return { tools: [], unavailable: [`${source.id}: ${missing.join(", ")}`] };
      return hub.tools.list(source).then(
        (tools) => ({
          tools: tools.map((t) => ({ ...t, name: `${source.id}.${t.name}`, bucket: hub.guard(`${source.id}.${t.name}`, {}).bucket })),
          unavailable: [],
        }),
        (error: unknown) => ({ tools: [], unavailable: [`${source.id}: ${errorMessage(error)}`] }),
      );
    }),
  );
  return { tools: results.flatMap((r) => r.tools), unavailable: results.flatMap((r) => r.unavailable) };
}
