import type * as restate from "@restatedev/restate-sdk";
import type { Hub } from "./hub.ts";
import type { ApprovalKind } from "./store.ts";

export interface FounderDecision {
  approved: boolean;
  note: string;
}

/** Suspends the workflow, holding no memory, until the founder decides on the dashboard. */
export async function askFounder(
  ctx: restate.Context,
  hub: Hub,
  request: { kind: ApprovalKind; runId: string | null; title: string; detail: unknown },
): Promise<FounderDecision> {
  const { id, promise } = ctx.awakeable<FounderDecision>();
  await ctx.run("request-approval", () => {
    hub.store.createApproval({ awakeable_id: id, kind: request.kind, run_id: request.runId, title: request.title, detail: request.detail });
    hub.store.audit({ event: "ASK_FIRST", runId: request.runId, detail: { title: request.title } });
  });
  return promise;
}

/** Runs the pre-tool hook inside a workflow. Returns null when the action may proceed, else the reason it may not. */
export async function passGuardrail(
  ctx: restate.Context,
  hub: Hub,
  action: { tool: string; args: Record<string, unknown>; runId: string | null; title: string },
): Promise<string | null> {
  const decision = await ctx.run("guardrail", () => {
    const result = hub.guard(action.tool, action.args);
    if (result.bucket === "NEVER_DO")
      hub.store.audit({ event: "GUARDRAIL_BLOCK", runId: action.runId, detail: { tool: action.tool, reason: result.reason } });
    return result;
  });
  if (decision.allowed) return null;
  if (decision.bucket === "NEVER_DO") return decision.reason;
  const founder = await askFounder(ctx, hub, {
    kind: "TOOL",
    runId: action.runId,
    title: action.title,
    detail: { tool: action.tool, args: action.args },
  });
  return founder.approved ? null : `The founder rejected ${action.tool}${founder.note === "" ? "" : `: ${founder.note}`}`;
}
