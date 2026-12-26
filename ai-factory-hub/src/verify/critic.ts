import type * as restate from "@restatedev/restate-sdk";
import { runAgentTurn, type Trace } from "../core/agent-call.ts";
import { CriticSchema, type Artifact, type Rubric, type SpecNode } from "../core/contracts.ts";
import type { Hub } from "../core/hub.ts";
import { criticPrompt } from "../core/prompts.ts";

type CriticReply = { criteria: { id: string; passed: boolean; issue: string }[] };

/** Pillars 2 and 3: a model from a different vendor scores every rubric criterion. A null critic means no review happened. */
export async function runCrossModelCritic(
  ctx: restate.Context,
  hub: Hub,
  review: { node: SpecNode; artifactRef: string; producerVendor: string },
  trace: Trace,
): Promise<{ critic: string | null; issues: string[]; costUsd: number }> {
  const body = await ctx.run("compose-review", () => {
    const artifact = hub.store.getArtifact(review.artifactRef).body as Artifact;
    const raw = artifact.rawRef === null ? null : String(hub.store.getArtifact(artifact.rawRef).body);
    return criticPrompt(review.node, artifact, raw);
  });
  const turn = await runAgentTurn(
    ctx, hub,
    { category: "cross_model_critic", excludeVendor: review.producerVendor, schema: CriticSchema, body },
    trace,
  );
  if (!turn.ok) return { critic: null, issues: [turn.error], costUsd: turn.costUsd };
  return { critic: turn.connectorId, issues: scoreRubric(review.node.rubric, turn.value), costUsd: turn.costUsd };
}

/** The hub decides pass or fail, not the critic: a criterion without an explicit pass is a failure. */
export function scoreRubric(rubric: Rubric, reply: CriticReply): string[] {
  return rubric.flatMap((item) => {
    const verdicts = reply.criteria.filter((c) => c.id === item.id);
    if (verdicts.length === 0) return [`[${item.id}] was not reviewed: ${item.criterion}`];
    const rejected = verdicts.filter((v) => !v.passed);
    return rejected.map((v) => `[${item.id}] ${v.issue === "" ? item.criterion : v.issue}`);
  });
}
