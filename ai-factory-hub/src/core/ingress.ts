import * as clients from "@restatedev/restate-sdk-clients";
import type { ToolResult } from "../drivers/tools.ts";
import type { FounderDecision } from "./approvals.ts";
import type { Answers, GoalSeed, MicroSpec } from "./contracts.ts";
import type { FactoryRun } from "./factory-run.ts";
import { quotaPoolObject, type PoolStatus } from "./router.ts";
import type { ToolCallInput, ToolCallWorkflow } from "./tool-call.ts";

const RUN: FactoryRun = { name: "FactoryRun" } as FactoryRun;
const TOOL_CALL: ToolCallWorkflow = { name: "ToolCall" } as ToolCallWorkflow;

/** The only way the HTTP and MCP interfaces talk to the durable engine. */
export class Engine {
  private readonly ingress: clients.Ingress;

  constructor(ingressUrl: string) {
    this.ingress = clients.connect({ url: ingressUrl });
  }

  async startRun(runId: string, goal: GoalSeed): Promise<void> {
    await this.ingress.workflowClient(RUN, runId).workflowSubmit(goal);
  }

  async submitAnswers(runId: string, answers: Answers): Promise<void> {
    await this.ingress.workflowClient(RUN, runId).submitAnswers(answers);
  }

  async lockSpec(runId: string, spec: MicroSpec): Promise<void> {
    await this.ingress.workflowClient(RUN, runId).lockSpec(spec);
  }

  async decide(awakeableId: string, decision: FounderDecision): Promise<void> {
    await this.ingress.resolveAwakeable(awakeableId, decision);
  }

  async deliverReply(awakeableId: string, raw: string): Promise<void> {
    await this.ingress.resolveAwakeable(awakeableId, raw);
  }

  async startToolCall(invocationId: string, input: ToolCallInput): Promise<void> {
    await this.ingress.workflowClient(TOOL_CALL, invocationId).workflowSubmit(input);
  }

  async awaitToolCall(invocationId: string): Promise<ToolResult> {
    return this.ingress.workflowClient(TOOL_CALL, invocationId).workflowAttach();
  }

  /** Null while the call is still running or waiting for approval. */
  async toolCallResult(invocationId: string): Promise<ToolResult | null> {
    const output = await this.ingress.workflowClient(TOOL_CALL, invocationId).workflowOutput();
    return output.ready ? output.result : null;
  }

  async poolStatus(poolId: string): Promise<PoolStatus> {
    return this.ingress.objectClient(quotaPoolObject, poolId).status();
  }

  async clearCooldown(poolId: string): Promise<void> {
    await this.ingress.objectClient(quotaPoolObject, poolId).clearCooldown();
  }
}
