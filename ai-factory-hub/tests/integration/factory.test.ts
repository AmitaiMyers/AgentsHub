import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { expectOk, specNode, TestBed, until } from "./harness.ts";

const bed = new TestBed();
beforeAll(() => bed.start());
afterAll(() => bed.stop());
beforeEach(async () => {
  for (const cli of ["claude", "codex", "muse"] as const) bed.setMode(cli, "ok");
  for (const pool of ["claude_pool", "codex_pool", "muse_pool"]) expectOk(await bed.api("POST", `/api/pools/${pool}/clear-cooldown`, {}));
});

const events = (run: any): string[] => run.audit.map((a: any) => a.event).reverse();

test("goal to repository branch: failover, rejected attempt, cross-vendor critic, dependent nodes", async () => {
  const repo = join(bed.root, "product");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" });
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(join(repo, "README.md"), "product\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "init");

  bed.setMode("claude", "rate_limited");
  const runId = await bed.launch(
    {
      title: "Greetings",
      nodes: [
        specNode({ id: "first", category: "surgical_code", instructions: "Please write one.txt START-BUGGY" }),
        specNode({
          id: "second", category: "surgical_code", instructions: "Please write two.txt", depends_on: ["first"],
          checks: [{ name: "sees-upstream-file", command: ["grep", "-q", "hello", "one.txt"] }],
        }),
      ],
    },
    { repo_path: repo },
  );
  const run = await bed.waitForStatus(runId, "COMPLETED");

  expect(run.nodes.map((n: any) => [n.node_id, n.producer, n.critic])).toEqual([
    ["first", "openai_codex", "muse_code"],
    ["second", "openai_codex", "muse_code"],
  ]);
  expect(events(run)).toContain("DRIVER_RATE_LIMITED");
  expect(events(run).filter((e) => e === "ATTEMPT_REJECTED")).toHaveLength(1);
  // The shared pool was switched off after the first failure, so Claude was asked exactly once.
  expect(bed.calls().filter((c) => c.startsWith("claude"))).toHaveLength(1);
  const { body } = await bed.api("GET", "/api/overview");
  const claudePool = body.pools.find((p: any) => p.id === "claude_pool");
  expect(claudePool.available).toBe(false);
  expect(claudePool.resetAt - Date.now()).toBeLessThan(61 * 60_000); // the reset time Claude reported, not the 300 minute default

  expect(git("show", `factory/${runId}:one.txt`)).toBe("hello\n");
  expect(git("show", `factory/${runId}:two.txt`)).toBe("hello\n");
  expect(git("branch", "--show-current").trim()).toBe("main");
  expect(readFileSync(join(bed.root, "deliverables", runId, "SUMMARY.md"), "utf8")).toContain("Wrote one.txt");
});

test("CLI sessions never receive the hub's secrets", async () => {
  process.env["HUB_VAULT_KEY"] = "must-not-leak";
  await bed.waitForStatus(await bed.launch({ title: "Env", nodes: [specNode({ id: "env", category: "surgical_code", instructions: "write env.txt" })] }), "COMPLETED");
  const seen = JSON.parse(readFileSync(join(bed.state, "claude.env.json"), "utf8"));
  expect(seen.HUB_VAULT_KEY).toBeUndefined();
  expect(seen.HUB_MCP_TOKEN).toMatch(/^[0-9a-f]{64}$/);
});

test("a crashed connector is skipped without using up an attempt", async () => {
  const runId = await bed.launch({ title: "Crash", nodes: [specNode({ id: "crash", category: "surgical_code", instructions: "write crash.txt", max_attempts: 1 })] });
  void runId;
  bed.setMode("claude", "crash");
  const second = await bed.launch({ title: "Crash", nodes: [specNode({ id: "crash", category: "surgical_code", instructions: "write crash.txt", max_attempts: 1 })] });
  const run = await bed.waitForStatus(second, "COMPLETED");
  expect(run.nodes[0].producer).toBe("openai_codex");
  await bed.waitForStatus(runId, "COMPLETED");
});

test("when every pool is cooling down the node sleeps and resumes by itself", async () => {
  bed.setMode("muse", "rate_limited");
  const runId = await bed.launch({ title: "Sleep", nodes: [specNode({ id: "nap", category: "solo_work", instructions: "write nap.txt" })] });
  await until(async () => events((await bed.api("GET", `/api/runs/${runId}`)).body).includes("ROUTER_SUSPENDED"), "suspension");
  bed.setMode("muse", "ok");
  const run = await bed.waitForStatus(runId, "COMPLETED");
  expect(run.nodes[0].producer).toBe("muse_code");
});

test("an escalated node waits for the founder, survives a hub restart, and uses the founder's hint", async () => {
  const runId = await bed.launch({ title: "Stuck", nodes: [specNode({ id: "stuck", category: "surgical_code", instructions: "write stuck.txt NEVER-FIX" })] });
  const approval = await bed.waitForApproval("ESCALATION");
  expect(approval.detail.issues).toEqual(["[correct] The greeting says BUG"]);
  await bed.restartHub();
  expectOk(await bed.api("POST", `/api/approvals/${approval.id}`, { approved: true, note: "say hello" }));
  await bed.waitForStatus(runId, "COMPLETED");
  expect((await bed.api("POST", `/api/approvals/${approval.id}`, { approved: true })).status).toBe(409);
});
