import type * as restate from "@restatedev/restate-sdk";
import { runAgentTurn, type Trace } from "../core/agent-call.ts";
import { normalizerOutputSchema, type Artifact, type SpecNode } from "../core/contracts.ts";
import type { Hub } from "../core/hub.ts";
import { normalizerPrompt } from "../core/prompts.ts";

/**
 * Lane B: turns a free-form reply into typed fields whose evidence must really occur in the reply.
 * `fatal` means the hub could not normalize at all, so asking the agent again would not help.
 */
export async function normalizeLaneB(
  ctx: restate.Context,
  hub: Hub,
  input: { node: SpecNode; raw: string },
  trace: Trace,
): Promise<{ artifactRef: string | null; fatal: boolean; issues: string[]; costUsd: number }> {
  const turn = await runAgentTurn(
    ctx, hub,
    {
      category: "lane_b_normalizer",
      excludeVendor: null,
      schema: normalizerOutputSchema(input.node.output_fields),
      body: normalizerPrompt(input.node, input.raw),
    },
    trace,
  );
  if (!turn.ok) return { artifactRef: null, fatal: true, issues: [turn.error], costUsd: turn.costUsd };
  const issues = findUngroundedFields(input.raw, input.node.output_fields.map((f) => f.name), turn.value.evidence);
  if (issues.length > 0) return { artifactRef: null, fatal: false, issues, costUsd: turn.costUsd };
  const artifactRef = await ctx.run("store-normalized", () => {
    const artifact: Artifact = {
      nodeId: input.node.id,
      summary: turn.value.summary,
      fields: turn.value.fields,
      patch: "",
      rawRef: hub.store.putArtifact("raw_reply", input.raw),
    };
    return hub.store.putArtifact("artifact", artifact);
  });
  return { artifactRef, fatal: false, issues: [], costUsd: turn.costUsd };
}

/** Deterministic fact grounding: every field needs a quote that is present in the reply. */
export function findUngroundedFields(raw: string, fields: string[], evidence: { field: string; quote: string }[]): string[] {
  const haystack = canonical(raw);
  return fields.flatMap((field) => {
    const quotes = evidence.filter((e) => e.field === field);
    if (quotes.length === 0) return [`The reply does not state '${field}'`];
    const invented = quotes.filter((e) => !haystack.includes(canonical(e.quote)));
    return invented.map((e) => `The value of '${field}' is not supported by the reply (quote not found: "${e.quote}")`);
  });
}

function canonical(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}
