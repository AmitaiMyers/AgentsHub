import { randomUUID } from "node:crypto";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Engine } from "../core/ingress.ts";
import { HubError } from "../core/errors.ts";
import type { Hub } from "../core/hub.ts";
import { listTools } from "../core/tool-call.ts";

const reply = (value: unknown, isError = false): CallToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
  isError,
});

/**
 * The hub as an MCP server. `agentId` comes from the bearer token, never from tool arguments,
 * so one agent cannot claim or answer another agent's task.
 */
export function createHubMcpServer(hub: Hub, engine: Engine, agentId: string): McpServer {
  const server = new McpServer({ name: "ai-factory-hub", version: "3.0.0" }, { instructions: hub.knowledge.constitution() });

  /** Every tool passes the pre-tool hook. Expected errors become tool errors that the agent can read. */
  const guarded = async (tool: string, args: Record<string, unknown>, action: () => Promise<CallToolResult>) => {
    const decision = hub.guard(tool, args);
    if (!decision.allowed) {
      hub.store.audit({ event: "GUARDRAIL_BLOCK", connectorId: agentId, detail: { tool, reason: decision.reason } });
      return reply(decision.reason, true);
    }
    return action().catch((error: unknown) => {
      if (error instanceof HubError) return reply(error.message, true);
      throw error;
    });
  };

  server.registerTool(
    "hub_claim_task",
    {
      description: "Claim the next task assigned to you. Returns null when there is none. Answer it with hub_submit_result.",
      inputSchema: z.object({}),
    },
    () =>
      guarded("hub_claim_task", {}, async () => {
        const task = hub.store.claimNextTask(agentId);
        if (task === null) return reply(null);
        hub.store.audit({ event: "TASK_CLAIMED", runId: task.run_id, nodeId: task.node_id, connectorId: agentId });
        return reply({ title: task.title, awakeableId: task.awakeable_id, contextRefId: task.context_ref });
      }),
  );

  server.registerTool(
    "hub_get_context",
    {
      description: "Fetch the instructions and context of a task you claimed, by its contextRefId.",
      inputSchema: z.object({ contextRefId: z.string().min(1) }),
    },
    (args) =>
      guarded("hub_get_context", args, async () => {
        if (!hub.store.ownsContext(agentId, args.contextRefId)) throw new HubError(403, "This context does not belong to one of your tasks");
        return reply(hub.store.getArtifact(args.contextRefId).body);
      }),
  );

  server.registerTool(
    "hub_submit_result",
    {
      description: "Submit the finished result of a claimed task. It is verified before anything is delivered.",
      inputSchema: z.object({ awakeableId: z.string().min(1), output: z.record(z.string(), z.unknown()) }),
    },
    (args) =>
      guarded("hub_submit_result", args, async () => {
        const task = hub.store.findOpenDispatch(agentId, { awakeableId: args.awakeableId });
        await engine.deliverReply(task.awakeable_id, JSON.stringify(args.output, null, 2));
        hub.store.closeDispatch(task.id, "SUBMITTED");
        return reply("ACCEPTED_FOR_LAYER2_VERIFICATION");
      }),
  );

  server.registerTool(
    "hub_list_tools",
    {
      description: "List the external tools you can call through the hub, with their input schema and safety bucket.",
      inputSchema: z.object({}),
    },
    () => guarded("hub_list_tools", {}, async () => reply(await listTools(hub))),
  );

  server.registerTool(
    "hub_call_tool",
    {
      description:
        "Call an external tool by its full name, for example 'kb.search'. ASK_FIRST tools return an invocationId; poll hub_get_tool_result until the founder has decided.",
      inputSchema: z.object({ tool: z.string().regex(/^[a-z][a-z0-9_]*\..+$/), args: z.record(z.string(), z.unknown()) }),
    },
    async ({ tool, args }) => {
      // The target tool is what matters here, so its own policy is evaluated, not one for "hub_call_tool".
      const decision = hub.guard(tool, args);
      const invocationId = `${agentId}:${randomUUID()}`;
      if (decision.bucket === "ASK_FIRST") {
        await engine.startToolCall(invocationId, { agentId, tool, args });
        return reply({ status: "PENDING_FOUNDER_APPROVAL", invocationId });
      }
      return guarded(tool, args, async () => {
        await engine.startToolCall(invocationId, { agentId, tool, args });
        const result = await engine.awaitToolCall(invocationId);
        return reply(result.text, result.isError);
      });
    },
  );

  server.registerTool(
    "hub_get_tool_result",
    {
      description: "Get the result of a tool call that waited for founder approval.",
      inputSchema: z.object({ invocationId: z.string().min(1) }),
    },
    (args) =>
      guarded("hub_get_tool_result", args, async () => {
        if (!args.invocationId.startsWith(`${agentId}:`)) throw new HubError(403, "This invocation belongs to another agent");
        const result = await engine.toolCallResult(args.invocationId);
        return result === null ? reply({ status: "PENDING" }) : reply(result.text, result.isError);
      }),
  );

  return server;
}
