import { expect, test } from "vitest";
import { findSpecIssues, parseReply, topologicalOrder, upstreamOf, workerOutputSchema, type SpecNode } from "../../src/core/contracts.ts";
import type { Manifest } from "../../src/core/registry.ts";
import { scoreRubric } from "../../src/verify/critic.ts";
import { findUngroundedFields } from "../../src/verify/normalizer.ts";

const node = (id: string, depends_on: string[] = [], extra: Partial<SpecNode> = {}): SpecNode => ({
  id, depends_on, title: id, category: "code", lane: "strict", instructions: "x", rubric: [{ id: "r", criterion: "c" }],
  output_fields: [], context_paths: [], checks: [], max_attempts: 1, ...extra,
});
const manifest = {
  quota_pools: {},
  connectors: [
    { id: "a", driver: "cli_subprocess", lane: "strict", capabilities: ["code"] },
    { id: "b", driver: "hub_mcp_pull", lane: "normalized", capabilities: ["errand"] },
  ],
} as unknown as Manifest;
const issues = (...nodes: SpecNode[]) => findSpecIssues({ title: "t", nodes }, manifest);

test("the lock check rejects everything that cannot run", () => {
  expect(issues(node("a"), node("b", ["a"]))).toEqual([]);
  expect(issues(node("a", ["b"]), node("b", ["a"]))).toEqual(["The node graph contains a cycle"]);
  expect(issues(node("a"), node("a"))).toEqual(["Duplicate node id 'a'"]);
  expect(issues(node("a", ["ghost"]))[0]).toContain("unknown node 'ghost'");
  expect(issues(node("a", [], { category: "magic" }))[0]).toContain("unregistered capability 'magic'");
  expect(issues(node("a", [], { category: "errand" }))[0]).toContain("no strict connector");
});

test("upstream nodes are transitive and ordered", () => {
  const nodes = [node("d", ["c", "b"]), node("c", ["a"]), node("b", ["a"]), node("a"), node("x")];
  expect(upstreamOf(nodes, "d").map((n) => n.id)).toEqual(["a", "c", "b"]);
  expect(topologicalOrder(nodes)).toHaveLength(5);
});

test("replies are parsed from bare JSON, prose and fenced blocks", () => {
  const schema = workerOutputSchema([{ name: "n", type: "number", description: "" }]);
  const value = { summary: "s", fields: { n: 1 }, files: [] };
  const text = JSON.stringify(value);
  for (const reply of [text, `Sure: ${text} bye`, `First {draft}\n\`\`\`json\n${text}\n\`\`\``]) expect(parseReply(schema, reply)).toEqual({ ok: true, value });
  expect(parseReply(schema, "no json")).toMatchObject({ ok: false });
  expect(parseReply(schema, JSON.stringify({ ...value, files: [{ path: "../../etc/passwd", content: "" }] }))).toMatchObject({ ok: false });
});

test("a criterion passes only when the critic says so explicitly", () => {
  const rubric = [{ id: "a", criterion: "A" }, { id: "b", criterion: "B" }];
  expect(scoreRubric(rubric, { criteria: [{ id: "a", passed: true, issue: "" }, { id: "b", passed: true, issue: "" }] })).toEqual([]);
  expect(scoreRubric(rubric, { criteria: [{ id: "a", passed: true, issue: "" }] })).toEqual(["[b] was not reviewed: B"]);
  expect(scoreRubric(rubric, { criteria: [{ id: "a", passed: true, issue: "" }, { id: "a", passed: false, issue: "no" }, { id: "b", passed: true, issue: "" }] })).toEqual(["[a] no"]);
});

test("Lane B fields need a quote that really is in the reply", () => {
  const raw = "Booked for\n 19:30 at Luigi’s.";
  expect(findUngroundedFields(raw, ["time"], [{ field: "time", quote: "booked for 19:30" }])).toEqual([]);
  expect(findUngroundedFields(raw, ["time"], [{ field: "time", quote: "20:00" }])[0]).toContain("not supported");
  expect(findUngroundedFields(raw, ["time", "price"], [{ field: "time", quote: "19:30" }])).toEqual(["The reply does not state 'price'"]);
});
