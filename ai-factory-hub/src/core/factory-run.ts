import * as restate from "@restatedev/restate-sdk";
import { commitDeliverable } from "../sink.ts";
import { runAgentTurn, type Trace } from "./agent-call.ts";
import { askFounder } from "./approvals.ts";
import {
  findSpecIssues, InterviewSchema, MicroSpecSchema, topologicalOrder, upstreamOf,
  type Answers, type GoalSeed, type Interview, type MicroSpec, type SpecNode,
} from "./contracts.ts";
import type { Hub } from "./hub.ts";
import { interviewPrompt, specPrompt } from "./prompts.ts";
import { isWorker, type Manifest } from "./registry.ts";
import type { RunRow } from "./store.ts";
import { LONG_STEP_OPTIONS, type NodeOrchestrator, type NodeResult } from "./workflow.ts";

const MAX_SPEC_DRAFTS = 3;
const PLANNER_NODE = "planner";

/** Goal, interview, locked micro-spec, node graph, verified delivery. One workflow instance per run id. */
export function createFactoryRun(hub: Hub, orchestrator: NodeOrchestrator) {
  return restate.workflow({
    name: "FactoryRun",
    options: LONG_STEP_OPTIONS,
    handlers: {
      run: async (ctx: restate.WorkflowContext, goal: GoalSeed): Promise<{ status: "COMPLETED" }> => {
        const run = new RunExecution(ctx, hub, goal, orchestrator);
        // Restate signals permanent failure only by exception; the dashboard has to learn about it.
        try {
          await run.execute();
        } catch (error) {
          if (error instanceof restate.TerminalError) await run.update({ status: "FAILED", detail: error.message });
          throw error;
        }
        return { status: "COMPLETED" };
      },
      submitAnswers: async (ctx: restate.WorkflowSharedContext, answers: Answers): Promise<void> => {
        await ctx.promise<Answers>("answers").resolve(answers);
      },
      lockSpec: async (ctx: restate.WorkflowSharedContext, spec: MicroSpec): Promise<void> => {
        await ctx.promise<MicroSpec>("locked-spec").resolve(spec);
      },
    },
  });
}
export type FactoryRun = ReturnType<typeof createFactoryRun>;

class RunExecution {
  private readonly ctx: restate.WorkflowContext;
  private readonly hub: Hub;
  private readonly goal: GoalSeed;
  private readonly orchestrator: NodeOrchestrator;
  private readonly trace: Trace;
  private spentUsd = 0;
  private approvedBudgetUsd: number;

  constructor(ctx: restate.WorkflowContext, hub: Hub, goal: GoalSeed, orchestrator: NodeOrchestrator) {
    this.ctx = ctx;
    this.hub = hub;
    this.goal = goal;
    this.orchestrator = orchestrator;
    this.trace = { runId: ctx.key, nodeId: PLANNER_NODE };
    this.approvedBudgetUsd = goal.budget_usd;
  }

  async execute(): Promise<void> {
    const interview = await this.interview();
    await this.update({ status: "AWAITING_ANSWERS", questions: JSON.stringify(interview.questions) });
    const answers = interview.questions.length === 0 ? {} : await this.ctx.promise<Answers>("answers");
    await this.update({ status: "DRAFTING_SPEC", answers: JSON.stringify(answers) });
    const draft = await this.draftSpec(interview, answers);
    await this.update({ status: "AWAITING_LOCK", spec: JSON.stringify(draft) });
    const spec = await this.ctx.promise<MicroSpec>("locked-spec");
    await this.update({ status: "EXECUTING", spec: JSON.stringify(spec) });
    const refs = await this.executeGraph(spec);
    await this.update({ status: "COMMITTING" });
    const delivery = await this.ctx.run(
      "commit-deliverable",
      () => commitDeliverable(this.hub, { id: this.ctx.key, goal: this.goal, spec, artifactRefs: topologicalOrder(spec.nodes).map((n) => refs[n.id]!) }),
      { maxRetryAttempts: 3 },
    );
    await this.update({ status: "COMPLETED", detail: delivery.branch === null ? delivery.directory : `${delivery.directory} · branch ${delivery.branch}` });
  }

  async update(patch: Partial<RunRow>): Promise<void> {
    await this.ctx.run(`run-${patch.status ?? "progress"}`, () => {
      this.hub.store.updateRun(this.ctx.key, { ...patch, spent_usd: this.spentUsd });
      if (patch.status !== undefined)
        this.hub.store.audit({ event: `RUN_${patch.status}`, runId: this.ctx.key, detail: patch.detail ?? null });
    });
  }

  private async interview(): Promise<Interview> {
    const body = await this.ctx.run("compose-interview", () => interviewPrompt(this.goal, this.hub.knowledge.library()));
    const turn = await runAgentTurn(this.ctx, this.hub, { category: "planning", excludeVendor: null, schema: InterviewSchema, body }, this.trace);
    this.spentUsd += turn.costUsd;
    if (!turn.ok) throw new restate.TerminalError(`The interview failed: ${turn.error}`);
    return turn.value;
  }

  private async draftSpec(interview: Interview, answers: Answers): Promise<MicroSpec> {
    let priorIssues: string[] = [];
    for (let draft = 1; draft <= MAX_SPEC_DRAFTS; draft++) {
      const body = await this.ctx.run("compose-spec", () =>
        specPrompt({
          goal: this.goal, interview, answers, priorIssues,
          library: this.hub.knowledge.library(),
          capabilities: plannableCapabilities(this.hub.registry.current()),
        }),
      );
      const turn = await runAgentTurn(this.ctx, this.hub, { category: "planning", excludeVendor: null, schema: MicroSpecSchema, body }, this.trace);
      this.spentUsd += turn.costUsd;
      if (!turn.ok) throw new restate.TerminalError(`Drafting the micro-spec failed: ${turn.error}`);
      priorIssues = await this.ctx.run("validate-spec", () => findSpecIssues(turn.value, this.hub.registry.current()));
      if (priorIssues.length === 0) return turn.value;
    }
    throw new restate.TerminalError(`No valid micro-spec after ${MAX_SPEC_DRAFTS} drafts: ${priorIssues.join("; ")}`);
  }

  /** Starts every node as soon as its dependencies are verified. Returns the artifact reference per node. */
  private async executeGraph(spec: MicroSpec): Promise<Record<string, string>> {
    const refs: Record<string, string> = {};
    const running = new Map<string, restate.RestatePromise<{ nodeId: string; result: NodeResult }>>();
    await this.saveNodes(spec.nodes.map((node) => ({ node, status: "PENDING" as const })));

    const start = async (node: SpecNode, founderNote: string) => {
      await this.requireBudget();
      await this.saveNodes([{ node, status: "RUNNING" }]);
      const upstreamRefs = upstreamOf(spec.nodes, node.id).map((n) => refs[n.id]!);
      const call = this.ctx
        .serviceClient(this.orchestrator)
        .executeNode({ runId: this.ctx.key, node, repoPath: this.goal.repo_path, upstreamRefs, founderNote });
      running.set(node.id, call.map((result, failure) => ({ nodeId: node.id, result: result ?? escalatedBy(failure!) })));
    };

    while (Object.keys(refs).length < spec.nodes.length) {
      const ready = spec.nodes.filter(
        (n) => refs[n.id] === undefined && !running.has(n.id) && n.depends_on.every((dep) => refs[dep] !== undefined),
      );
      for (const node of ready) await start(node, "");

      const { nodeId, result } = await restate.RestatePromise.race([...running.values()]);
      running.delete(nodeId);
      this.spentUsd += result.costUsd;
      const node = spec.nodes.find((n) => n.id === nodeId)!;
      if (result.status === "COMPLETED") {
        refs[nodeId] = result.artifactRef;
        await this.saveNodes([{ node, status: "COMPLETED", result }]);
        continue;
      }
      await this.saveNodes([{ node, status: "ESCALATED", result }]);
      const decision = await askFounder(this.ctx, this.hub, {
        kind: "ESCALATION",
        runId: this.ctx.key,
        title: `Retry "${node.title}"? It did not pass verification`,
        detail: { nodeId, issues: result.issues },
      });
      if (!decision.approved) throw new restate.TerminalError(`The founder stopped the run at '${nodeId}'`);
      await start(node, decision.note);
    }
    return refs;
  }

  private async requireBudget(): Promise<void> {
    if (this.spentUsd < this.approvedBudgetUsd) return;
    const decision = await askFounder(this.ctx, this.hub, {
      kind: "BUDGET",
      runId: this.ctx.key,
      title: `Budget of $${this.approvedBudgetUsd} is used up. Add another $${this.goal.budget_usd}?`,
      detail: { spentUsd: this.spentUsd },
    });
    if (!decision.approved) throw new restate.TerminalError("The founder stopped the run at the budget limit");
    this.approvedBudgetUsd = this.spentUsd + this.goal.budget_usd;
  }

  private async saveNodes(
    updates: { node: SpecNode; status: "PENDING" | "RUNNING" | "COMPLETED" | "ESCALATED"; result?: NodeResult }[],
  ): Promise<void> {
    await this.ctx.run("save-nodes", () => {
      for (const { node, status, result } of updates) {
        const completed = result?.status === "COMPLETED" ? result : null;
        this.hub.store.saveNode({
          run_id: this.ctx.key,
          node_id: node.id,
          status,
          producer: completed?.producer ?? null,
          critic: completed?.critic ?? null,
          artifact_ref: completed?.artifactRef ?? null,
          issues: result?.status === "ESCALATED" ? result.issues : [],
        });
      }
      this.hub.store.updateRun(this.ctx.key, { spent_usd: this.spentUsd });
    });
  }
}

function escalatedBy(failure: restate.TerminalError): NodeResult {
  return { status: "ESCALATED", issues: [failure.message], costUsd: 0 };
}

/** Capabilities the planner may assign to nodes, without the hub's own internal roles. */
export function plannableCapabilities(manifest: Manifest): { capability: string; lanes: string[] }[] {
  const internal = new Set(["planning", "cross_model_critic", "lane_b_normalizer"]);
  const lanes = new Map<string, Set<string>>();
  for (const worker of manifest.connectors.filter(isWorker))
    for (const capability of worker.capabilities.filter((c) => !internal.has(c)))
      lanes.set(capability, (lanes.get(capability) ?? new Set()).add(worker.lane));
  return [...lanes].map(([capability, set]) => ({ capability, lanes: [...set].sort() }));
}
