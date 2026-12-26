import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "@restatedev/restate-sdk-clients";
import { afterAll, beforeAll, expect, test } from "vitest";
import { quotaPoolObject } from "../../src/core/router.ts";
import { BRIDGE_TOKEN, DUET_TOKEN, expectOk, specNode, TestBed, until } from "./harness.ts";

const bed = new TestBed();
beforeAll(() => bed.start());
afterAll(() => bed.stop());

test("an MCP agent pulls a task; its prose is normalized with grounded evidence", async () => {
  bed.modelReply = () => ({ summary: "Three meetings", fields: { meetings: 3 }, evidence: [{ field: "meetings", quote: "three meetings" }] });
  const runId = await bed.launch({
    title: "Brief",
    nodes: [specNode({ id: "brief", category: "saas_ops", lane: "normalized", instructions: "Count today's meetings", output_fields: [{ name: "meetings", type: "number", description: "How many" }] })],
  });
  const { call, client } = await bed.mcp(DUET_TOKEN);
  expect(client.getInstructions()).toContain("shared constitution");
  const task = await until(async () => JSON.parse((await call("hub_claim_task")).text), "a task");
  expect(JSON.parse((await call("hub_claim_task")).text)).toEqual(task); // claiming again after a crash returns the same task
  expect(JSON.parse((await call("hub_get_context", { contextRefId: task.contextRefId })).text).message).toContain("Count today's meetings");

  const thief = await bed.mcp(bed.running.hub.sessionTokenFor("openai_codex"));
  expect((await thief.call("hub_get_context", { contextRefId: task.contextRefId })).isError).toBe(true);
  expect((await thief.call("hub_submit_result", { awakeableId: task.awakeableId, output: {} })).isError).toBe(true);

  expect((await call("hub_submit_result", { awakeableId: task.awakeableId, output: { answer: "You have three meetings today." } })).text).toBe("ACCEPTED_FOR_LAYER2_VERIFICATION");
  const run = await bed.waitForStatus(runId, "COMPLETED");
  expect(run.nodes[0].producer).toBe("duet");
  expect(run.nodes[0].critic).toBe("openai_codex"); // Claude Code shares Duet's vendor
  expect(run.spent_usd).toBeCloseTo(0.011);
  const artifact = await bed.api("GET", `/api/artifacts/${run.nodes[0].artifact_ref}`);
  expect(artifact.body.body.fields).toEqual({ meetings: 3 });
});

test("a Telegram errand needs approval first and continues when the reply arrives", async () => {
  bed.modelReply = () => ({ summary: "Booked", fields: { time: "19:30" }, evidence: [{ field: "time", quote: "19:30" }] });
  const runId = await bed.launch({
    title: "Dinner",
    nodes: [specNode({ id: "dinner", category: "errand", lane: "normalized", instructions: "Book a table", output_fields: [{ name: "time", type: "string", description: "Booked time" }] })],
  });
  const approval = await bed.waitForApproval("TOOL");
  expect(bed.telegram).toHaveLength(0);
  expectOk(await bed.api("POST", `/api/approvals/${approval.id}`, { approved: true }));
  const sent = await until(async () => bed.telegram[0], "the Telegram message");
  const update = { message: { text: "Booked for 19:30, two people.", reply_to_message: { text: sent.text } } };
  const post = (secret: string) =>
    fetch(`${bed.config.publicUrl}/hooks/telegram/phone`, {
      method: "POST", body: JSON.stringify(update), headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
    });
  expect((await post("wrong-token")).status).toBe(401);
  expect((await post(BRIDGE_TOKEN)).status).toBe(200);
  await bed.waitForStatus(runId, "COMPLETED");
  expect((await post(BRIDGE_TOKEN)).status).toBe(200); // Telegram may deliver an update twice
});

test("a rejected errand is not handed to anyone else", async () => {
  const runId = await bed.launch({ title: "No", nodes: [specNode({ id: "no", category: "errand", lane: "normalized", instructions: "Buy a boat" })] });
  const sentBefore = bed.telegram.length;
  const approval = await bed.waitForApproval("TOOL");
  expectOk(await bed.api("POST", `/api/approvals/${approval.id}`, { approved: false, note: "too expensive" }));
  const escalation = await bed.waitForApproval("ESCALATION");
  expect(escalation.detail.issues[0]).toContain("too expensive");
  expectOk(await bed.api("POST", `/api/approvals/${escalation.id}`, { approved: false }));
  await bed.waitForStatus(runId, "FAILED");
  expect(bed.telegram).toHaveLength(sentBefore);
});

test("tools called through /mcp follow the three buckets", async () => {
  const { call } = await bed.mcp("ignored", `/mcp/t/${DUET_TOKEN}`);
  const listed = JSON.parse((await call("hub_list_tools")).text);
  expect(listed.unavailable).toEqual([]);
  expect(listed.tools.map((t: any) => [t.name, t.bucket])).toEqual([["kb.search", "ALWAYS_DO"], ["gated_kb.search", "ASK_FIRST"]]);

  expect((await call("hub_call_tool", { tool: "kb.search", args: { query: "brand guidelines" } })).text).toContain("kb/brand_guidelines/README.md:1");
  expect((await call("hub_call_tool", { tool: "gated_kb.wipe", args: {} })).text).toContain("NEVER_DO");
  expect((await call("hub_call_tool", { tool: "unknown.tool", args: {} })).text).toContain("Default-deny");
  expect((await call("hub_call_tool", { tool: "kb.search", args: { query: `leak ${BRIDGE_TOKEN}` } })).text).toContain("secret BRIDGE_TOKEN");

  const pending = JSON.parse((await call("hub_call_tool", { tool: "gated_kb.search", args: { query: "gold examples" } })).text);
  expect(JSON.parse((await call("hub_get_tool_result", { invocationId: pending.invocationId })).text)).toEqual({ status: "PENDING" });
  const approval = await bed.waitForApproval("TOOL");
  expectOk(await bed.api("POST", `/api/approvals/${approval.id}`, { approved: true }));
  const result = await until(async () => {
    const { text } = await call("hub_get_tool_result", { invocationId: pending.invocationId });
    return !text.includes("PENDING") && text;
  }, "the approved tool result");
  expect(result).toContain("kb/gold_examples/README.md");
});

test("the API rejects bad tokens, early answers and invalid specs", async () => {
  expect((await bed.api("GET", "/api/overview", undefined, "wrong")).status).toBe(401);
  await expect(bed.mcp("wrong")).rejects.toThrow();
  writeFileSync(join(bed.state, "spec.json"), JSON.stringify({ title: "x", nodes: [specNode({ id: "a", category: "surgical_code", instructions: "write a.txt" })] }));
  const { body } = await bed.api("POST", "/api/runs", { goal: "Write a friendly greeting", budget_usd: 5, risk: "low" });
  expect((await bed.api("POST", `/api/runs/${body.id}/lock`, {})).status).toBe(409);
  await bed.waitForStatus(body.id, "AWAITING_ANSWERS");
  expect((await bed.api("POST", `/api/runs/${body.id}/answers`, {})).body.error).toContain("audience");
  expectOk(await bed.api("POST", `/api/runs/${body.id}/answers`, { audience: "me" }));
  const { spec } = await bed.waitForStatus(body.id, "AWAITING_LOCK");
  spec.nodes[0].depends_on = ["a"];
  expect((await bed.api("POST", `/api/runs/${body.id}/lock`, spec)).body.error).toContain("cycle");
});

test("parallel reservations never exceed the daily cap", async () => {
  const pool = connect({ url: bed.config.restateIngressUrl }).objectClient(quotaPoolObject, "cap_test");
  const grants = await Promise.all(Array.from({ length: 10 }, () => pool.reserveSpendUsd({ amountUsd: 0.3, dailyCapUsd: 1 })));
  expect(grants.filter((g) => g.granted)).toHaveLength(3);
  expect(await pool.status()).toMatchObject({ available: false, spentUsd: expect.closeTo(0.9) });
  await pool.settleSpendUsd({ day: grants[0]!.day, reservedUsd: 0.3, actualUsd: 0.1 });
  expect((await pool.status()).spentUsd).toBeCloseTo(0.7);
});
