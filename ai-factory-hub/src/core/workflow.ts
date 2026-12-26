import * as restate from "@restatedev/restate-sdk";
import { sendToChannel } from "../drivers/async-channel.ts";
import { runCrossModelCritic } from "../verify/critic.ts";
import { normalizeLaneB } from "../verify/normalizer.ts";
import { runExternalSignals } from "../verify/signals.ts";
import { callSyncDriver, costOf, isSync, type SyncConnector, type Trace } from "./agent-call.ts";
import { passGuardrail } from "./approvals.ts";
import { parseReply, toJsonSchema, workerOutputSchema, type Artifact, type SpecNode } from "./contracts.ts";
import type { Hub } from "./hub.ts";
import { conversationalPrompt, framed, workerPrompt, type ContextSlice } from "./prompts.ts";
import type { AsyncConnector, PullConnector, WorkerConnector } from "./registry.ts";
import { selectOptimalConnector } from "./router.ts";
import { Workspace } from "./workspace.ts";

export interface TaskInput {
  runId: string;
  node: SpecNode;
  repoPath: string | null;
  /** Claim-check references of every direct and indirect dependency, dependencies first. */
  upstreamRefs: string[];
  /** Hint from the founder after an escalation. */
  founderNote: string;
}
export type NodeResult =
  | { status: "COMPLETED"; artifactRef: string; producer: string; critic: string; costUsd: number }
  | { status: "ESCALATED"; issues: string[]; costUsd: number };

/** What one worker execution led to. */
type Production =
  | { kind: "ARTIFACT"; artifactRef: string }
  | { kind: "REJECTED"; issues: string[]; artifactRef: string | null }
  | { kind: "ROUTE_AGAIN"; excludeWorker: boolean }
  | { kind: "FATAL"; issues: string[] };

/** CLI steps run for up to two hours, so Restate must not abort a busy handler before that. */
export const LONG_STEP_OPTIONS = { inactivityTimeout: { minutes: 1 }, abortTimeout: { hours: 3 } } as const;

export function createNodeOrchestrator(hub: Hub) {
  return restate.service({
    name: "NodeOrchestrator",
    options: { ...LONG_STEP_OPTIONS, ingressPrivate: true },
    handlers: {
      executeNode: async (ctx: restate.Context, task: TaskInput): Promise<NodeResult> => {
        const { node } = task;
        const trace: Trace = { runId: task.runId, nodeId: node.id };
        const excluded: string[] = [];
        let critiques = task.founderNote === "" ? [] : [`Founder guidance: ${task.founderNote}`];
        let rejectedRef: string | null = null;
        let costUsd = 0;
        const spend = (usd: number) => (costUsd += usd);
        const escalate = (issues: string[]): NodeResult => ({ status: "ESCALATED", issues, costUsd });

        const contextRef = await ctx.run("build-context", () => buildContext(hub, task));

        // Only a rejected answer uses up an attempt; rate limits and outages just route again.
        let attempt = 1;
        while (attempt <= node.max_attempts) {
          const worker = await selectOptimalConnector(
            ctx, hub,
            { category: node.category, requiresStrictJson: node.lane === "strict", excludeVendor: null, excludeConnectorIds: excluded },
            trace,
          );
          if (worker === null) return escalate([`No usable connector for '${node.category}'`, ...critiques]);

          const production: Production = isSync(worker)
            ? await produceStrict(ctx, hub, worker, { task, contextRef, critiques, rejectedRef, attempt }, trace, spend)
            : await produceConversational(ctx, hub, worker, { task, contextRef, critiques }, trace, spend);

          if (production.kind === "FATAL") return escalate(production.issues);
          if (production.kind === "ROUTE_AGAIN") {
            if (production.excludeWorker) excluded.push(worker.id);
            continue;
          }
          let issues: string[];
          if (production.kind === "ARTIFACT") {
            const review = await runCrossModelCritic(
              ctx, hub, { node, artifactRef: production.artifactRef, producerVendor: worker.vendor }, trace,
            );
            spend(review.costUsd);
            if (review.critic === null) return escalate(review.issues);
            if (review.issues.length === 0)
              return await accept(ctx, hub, { artifactRef: production.artifactRef, worker, critic: review.critic, costUsd }, trace);
            issues = review.issues;
          } else {
            issues = production.issues;
          }
          await ctx.run("audit-rejected", () =>
            hub.store.audit({ event: "ATTEMPT_REJECTED", ...trace, connectorId: worker.id, detail: { attempt, issues } }),
          );
          critiques = issues;
          rejectedRef = production.artifactRef;
          attempt++;
        }
        return escalate(critiques);
      },
    },
  });
}
export type NodeOrchestrator = ReturnType<typeof createNodeOrchestrator>;

async function accept(
  ctx: restate.Context,
  hub: Hub,
  result: { artifactRef: string; worker: WorkerConnector; critic: string; costUsd: number },
  trace: Trace,
): Promise<NodeResult> {
  await ctx.run("record-verdict", () => {
    hub.store.addPassingVerdict(result.artifactRef, result.worker.id, result.critic);
    hub.store.audit({ event: "VERIFIED", ...trace, connectorId: result.worker.id, detail: { critic: result.critic, artifactRef: result.artifactRef } });
  });
  return {
    status: "COMPLETED",
    artifactRef: result.artifactRef,
    producer: result.worker.id,
    critic: result.critic,
    costUsd: result.costUsd,
  };
}

// --- Lane A: CLI and API workers ---------------------------------------------------------------------

async function produceStrict(
  ctx: restate.Context,
  hub: Hub,
  worker: SyncConnector,
  work: { task: TaskInput; contextRef: string; critiques: string[]; rejectedRef: string | null; attempt: number },
  trace: Trace,
  spend: (usd: number) => void,
): Promise<Production> {
  const { node } = work.task;
  const workspaceId = `${trace.runId}--${node.id}`;
  const outputSchema = workerOutputSchema(node.output_fields);
  const schema = toJsonSchema(outputSchema);
  const prompt = await ctx.run("compose-task", () => {
    const slice = hub.store.getArtifact(work.contextRef).body as ContextSlice;
    const body = workerPrompt(node, slice, work.critiques, worker.driver === "cli_subprocess");
    return framed(hub.knowledge.constitution(), hub.knowledge.skillFor(node.category), body, schema);
  });
  const prepare = async (workspace: Workspace) => {
    await workspace.prepare(work.task.repoPath, patchesOf(hub, work.task.upstreamRefs));
    if (work.rejectedRef !== null) await workspace.applyPatch(artifactOf(hub, work.rejectedRef).patch);
  };
  const outcome = await callSyncDriver(ctx, hub, worker, { prompt, schema, workspaceId, prepare }, trace);
  spend(costOf(outcome));
  if (outcome.status !== "OK") return { kind: "ROUTE_AGAIN", excludeWorker: outcome.status === "FAILED" };

  const reply = parseReply(outputSchema, outcome.text);
  if (!reply.ok) return { kind: "REJECTED", issues: [reply.error], artifactRef: work.rejectedRef };

  return ctx.run(`external-signals-${work.attempt}`, async (): Promise<Production> => {
    const workspace = new Workspace(hub.config.root, workspaceId);
    const escaped = workspace.writeFiles(reply.value.files);
    if (escaped !== null) return { kind: "REJECTED", issues: [`File path leaves the workspace: ${escaped}`], artifactRef: work.rejectedRef };
    const artifact: Artifact = {
      nodeId: node.id,
      summary: reply.value.summary,
      fields: reply.value.fields,
      patch: await workspace.collectPatch(), // taken before the checks, so their build output is not delivered
      rawRef: null,
    };
    const leaked = hub.vault.findLeak(JSON.stringify(artifact));
    if (leaked !== null) return { kind: "REJECTED", issues: [`The output contains the value of secret ${leaked}`], artifactRef: work.rejectedRef };
    const artifactRef = hub.store.putArtifact("artifact", artifact);
    const issues = await runExternalSignals(node, workspace, hub.config.checkImage);
    return issues.length === 0 ? { kind: "ARTIFACT", artifactRef } : { kind: "REJECTED", issues, artifactRef };
  }, { maxRetryAttempts: 3 });
}

// --- Lane B: agents that pull work over MCP or answer over e-mail and Telegram -------------------------

async function produceConversational(
  ctx: restate.Context,
  hub: Hub,
  worker: PullConnector | AsyncConnector,
  work: { task: TaskInput; contextRef: string; critiques: string[] },
  trace: Trace,
  spend: (usd: number) => void,
): Promise<Production> {
  const { node } = work.task;
  const message = await ctx.run("compose-message", () =>
    conversationalPrompt(node, hub.store.getArtifact(work.contextRef).body as ContextSlice, work.critiques),
  );
  const refusal = await passGuardrail(ctx, hub, {
    tool: worker.driver === "async_channel" ? `driver.async_channel.${worker.id}` : "driver.hub_mcp_pull",
    args: { connector: worker.id, message },
    runId: trace.runId,
    title: `Send "${node.title}" to ${worker.id}`,
  });
  // A founder's "no" is about the action itself, so another vendor must not carry it out instead.
  if (refusal !== null) return { kind: "FATAL", issues: [refusal] };

  const dispatchId = ctx.rand.uuidv4();
  const { id: awakeableId, promise } = ctx.awakeable<string>();
  const undelivered = await ctx.run("dispatch-async", async () => {
    const context_ref = hub.store.putArtifact("task", { message });
    hub.store.createDispatch({
      id: dispatchId, awakeable_id: awakeableId, connector_id: worker.id, run_id: trace.runId, node_id: node.id, context_ref, title: node.title,
    });
    hub.store.audit({ event: "DISPATCH", ...trace, connectorId: worker.id, pool: worker.quota_pool, detail: { dispatchId } });
    if (worker.driver === "hub_mcp_pull") return null;
    return sendToChannel(worker, hub.vault.resolve(worker.secret_ref), { dispatchId, title: node.title, prompt: message });
  }, { maxRetryAttempts: 3 });
  if (undelivered !== null) {
    await ctx.run("audit-undelivered", () => {
      hub.store.closeDispatch(dispatchId, "EXPIRED");
      hub.store.audit({ event: "DRIVER_FAILED", ...trace, connectorId: worker.id, detail: hub.vault.redact(undelivered) });
    });
    return { kind: "ROUTE_AGAIN", excludeWorker: true };
  }

  const reply = await promise.orTimeout({ minutes: worker.reply_timeout_minutes }).map((value, failure) => {
    if (failure === undefined) return value!;
    if (failure instanceof restate.TimeoutError) return null;
    throw failure;
  });
  if (reply === null) {
    await ctx.run("audit-timeout", () => {
      hub.store.closeDispatch(dispatchId, "EXPIRED");
      hub.store.audit({ event: "REPLY_TIMEOUT", ...trace, connectorId: worker.id });
    });
    // The errand may still have happened, so a second agent must not repeat it unasked.
    return { kind: "FATAL", issues: [`${worker.id} did not answer within ${worker.reply_timeout_minutes} minutes`] };
  }

  const normalized = await normalizeLaneB(ctx, hub, { node, raw: reply }, trace);
  spend(normalized.costUsd);
  if (normalized.fatal) return { kind: "FATAL", issues: normalized.issues };
  if (normalized.artifactRef === null) return { kind: "REJECTED", issues: normalized.issues, artifactRef: null };
  return { kind: "ARTIFACT", artifactRef: normalized.artifactRef };
}

// --- claim-check context -------------------------------------------------------------------------------

function artifactOf(hub: Hub, ref: string): Artifact {
  return hub.store.getArtifact(ref).body as Artifact;
}

export function patchesOf(hub: Hub, refs: readonly string[]): string[] {
  return refs.map((ref) => artifactOf(hub, ref).patch);
}

/** Stores the minimal slice this node may see: results of its dependencies plus the files it named. */
async function buildContext(hub: Hub, task: TaskInput): Promise<string> {
  const workspace = new Workspace(hub.config.root, `${task.runId}--${task.node.id}--context`);
  await workspace.prepare(task.repoPath, patchesOf(hub, task.upstreamRefs));
  const slice: ContextSlice = {
    nodeId: task.node.id,
    upstream: task.upstreamRefs.map((ref) => {
      const { nodeId, summary, fields } = artifactOf(hub, ref);
      return { nodeId, summary, fields };
    }),
    files: workspace.readFiles(task.node.context_paths),
  };
  workspace.remove();
  return hub.store.putArtifact("context", slice);
}
