import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { ApiConnector, CliConnector } from "../../src/core/registry.ts";
import { Workspace } from "../../src/core/workspace.ts";
import { runApiModel, worstCaseCostUsd } from "../../src/drivers/api-model.ts";
import { runCliAgent } from "../../src/drivers/cli.ts";
import { findHubRef } from "../../src/drivers/async-channel.ts";
import { toJsonSchema, MicroSpecSchema } from "../../src/core/contracts.ts";

const temp = () => mkdtempSync(join(tmpdir(), "hub-unit-"));

// --- CLI ---

const runScript = (script: string, extra: Partial<CliConnector> = {}) => {
  const lines: string[] = [];
  const connector = { id: "cli", driver: "cli_subprocess", command: [process.execPath, "-e", script], env_passthrough: [], timeout_minutes: 1, ...extra } as unknown as CliConnector;
  return runCliAgent(connector, { prompt: "PROMPT", cwd: temp(), hubRoot: "/hub", hubMcpUrl: "http://x", hubMcpToken: "t", onLine: (l) => lines.push(l) }).then((outcome) => ({ outcome, lines }));
};
const emit = (event: unknown) => `console.log(${JSON.stringify(JSON.stringify(event))});`;

test("the prompt reaches the CLI on stdin or as an argument", async () => {
  const stdin = await runScript(`process.stdin.on("data", (d) => console.log(JSON.stringify({ result: "got " + d })))`);
  expect(stdin.outcome).toEqual({ status: "OK", text: "got PROMPT", costUsd: 0 });
  const argv = await runScript("", { command: [process.execPath, "-e", "console.log(process.argv[1])", "{{prompt}}"] });
  expect(argv.outcome).toMatchObject({ text: "PROMPT" });
});

test("talking about rate limits is not a rate limit; an error that names one is", async () => {
  const fine = await runScript(emit({ type: "result", is_error: false, result: "I added a rate limit (429) handler" }));
  expect(fine.outcome.status).toBe("OK");
  expect(fine.lines).toHaveLength(1);
  const codex = await runScript(emit({ type: "turn.failed", error: { message: "You've hit your usage limit" } }) + "process.exit(1)");
  expect(codex.outcome).toMatchObject({ status: "RATE_LIMITED", cooldownMinutes: null });
});

test("missing binaries, crashes and timeouts are failures, not exceptions", async () => {
  expect((await runScript("", { command: ["/does/not/exist"] })).outcome).toMatchObject({ status: "FAILED" });
  expect((await runScript("process.exit(3)")).outcome).toMatchObject({ status: "FAILED" });
  expect((await runScript("setInterval(() => {}, 1000)", { timeout_minutes: 0.01 })).outcome).toMatchObject({ detail: expect.stringContaining("timed out") });
});

// --- API protocols against a local HTTP server ---

let server: Server;
let respond: (path: string, body: any) => { status?: number; headers?: Record<string, string>; body: unknown };
let seen: { path: string; headers: Record<string, unknown>; body: any };
beforeAll(async () => {
  server = createServer(async (req, res) => {
    seen = { path: req.url!, headers: req.headers, body: await json(req) };
    const reply = respond(seen.path, seen.body);
    res.writeHead(reply.status ?? 200, { "content-type": typeof reply.body === "string" ? "text/event-stream" : "application/json", ...reply.headers });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
afterAll(() => server.close());

const api = (protocol: ApiConnector["protocol"], extra: Partial<ApiConnector> = {}) =>
  ({
    id: "api", driver: "api_model", protocol, model: "m", base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    max_output_tokens: 1000, pricing: { input_usd_per_mtok: 1, output_usd_per_mtok: 10 }, ...extra,
  }) as ApiConnector;
const call = { prompt: "hi", secret: "key-123456", schema: toJsonSchema(MicroSpecSchema) };
const OK = { status: "OK", text: "{}", costUsd: 0.0002 }; // 100 input and 10 output tokens

test("OpenAI Responses, with the hub's MCP tunnel", async () => {
  respond = () => ({ body: { output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "{}" }] }], usage: { input_tokens: 100, output_tokens: 10 } } });
  expect(await runApiModel(api("openai_responses", { mcp_tunnel_id: "tunnel_1" }), call)).toEqual(OK);
  expect(seen.path).toBe("/responses");
  expect(seen.headers["authorization"]).toBe("Bearer key-123456");
  expect(seen.body.tools[0]).toMatchObject({ type: "mcp", tunnel_id: "tunnel_1" });
  expect(JSON.stringify(seen.body.text.format.schema)).not.toMatch(/"(minLength|pattern|maxItems)"/);
});

test("OpenAI-compatible endpoints without a key", async () => {
  respond = () => ({ body: { choices: [{ message: { content: "{}" } }], usage: { prompt_tokens: 100, completion_tokens: 10 } } });
  expect(await runApiModel(api("openai_compatible"), { ...call, secret: null })).toEqual(OK);
  expect(seen.headers["authorization"]).toBeUndefined();
});

test("Google GenAI counts thinking tokens and leaves thoughts out", async () => {
  respond = () => ({
    body: {
      candidates: [{ content: { parts: [{ text: "hmm", thought: true }, { text: "{}" }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 4, thoughtsTokenCount: 6 },
    },
  });
  expect(await runApiModel(api("google_genai"), call)).toEqual(OK);
  expect(seen.path).toBe("/models/m:generateContent");
  respond = () => ({ body: { usageMetadata: { promptTokenCount: 100 } } });
  expect(await runApiModel(api("google_genai"), call)).toMatchObject({ status: "FAILED", costUsd: 0.0001 });
});

const anthropicStream = (stop_reason: string) =>
  [
    { type: "message_start", message: { id: "x", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "{}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

test("Anthropic Messages through the SDK; refusals are failures that still cost money", async () => {
  respond = () => ({ body: anthropicStream("end_turn") });
  expect(await runApiModel(api("anthropic_messages"), call)).toEqual(OK);
  expect(seen.path).toBe("/v1/messages");
  expect(seen.body.output_config.format.type).toBe("json_schema");
  respond = () => ({ body: anthropicStream("refusal") });
  expect(await runApiModel(api("anthropic_messages"), call)).toMatchObject({ status: "FAILED", costUsd: 0.0002 });
});

test.each(["openai_responses", "anthropic_messages"] as const)("%s: 429 cools down, other errors fail over", async (protocol) => {
  respond = () => ({ status: 429, headers: { "retry-after": "90" }, body: { error: { message: "slow down" } } });
  expect(await runApiModel(api(protocol), call)).toMatchObject({ status: "RATE_LIMITED", cooldownMinutes: 2 });
  respond = () => ({ status: 401, body: { error: { message: "bad key" } } });
  expect(await runApiModel(api(protocol), call)).toMatchObject({ status: "FAILED" });
  expect(await runApiModel(api(protocol, { base_url: "http://127.0.0.1:1" }), call)).toMatchObject({ status: "FAILED" });
});

test("an empty OpenAI balance is a failure, because waiting does not help", async () => {
  respond = () => ({ status: 429, body: { error: { code: "insufficient_quota" } } });
  expect(await runApiModel(api("openai_responses"), call)).toMatchObject({ status: "FAILED" });
});

test("the worst case covers the full output allowance", () => {
  expect(worstCaseCostUsd(api("openai_responses"), { prompt: "", schema: {} })).toBeCloseTo(0.01, 4);
});

// --- async channel and workspace ---

test("the task tag is found in subject, body or quoted text", () => {
  expect(findHubRef("Re: [HUB-REF:ab-12] hi", "body")).toBe("ab-12");
  expect(findHubRef(undefined, "x [hub-ref:ab-12]")).toBe("ab-12");
  expect(findHubRef("none", undefined)).toBeNull();
});

test("a workspace applies upstream patches and collects only its own changes", async () => {
  const root = temp();
  const first = new Workspace(root, "first");
  await first.prepare(null, []);
  expect(first.writeFiles([{ path: "a/one.txt", content: "one\n" }])).toBeNull();
  const patch = await first.collectPatch();
  const second = new Workspace(root, "second");
  await second.prepare(null, [patch]);
  writeFileSync(join(second.dir, "two.bin"), Buffer.from([0, 1, 2, 255]));
  const own = await second.collectPatch();
  expect(own).toContain("two.bin");
  expect(own).not.toContain("one.txt");
  await first.prepare(null, [patch, own]);
  expect(readFileSync(join(first.dir, "two.bin"))).toEqual(Buffer.from([0, 1, 2, 255]));
});

test("an agent cannot escape through links or run code in the hub through git", async () => {
  const root = temp();
  const outside = temp();
  const workspace = new Workspace(root, "w");
  await workspace.prepare(null, []);
  symlinkSync(outside, join(workspace.dir, "link"));
  expect(workspace.writeFiles([{ path: "link/x", content: "" }])).toBe("link/x");
  expect(workspace.writeFiles([{ path: ".git/hooks/pre-commit", content: "" }])).toBe(".git/hooks/pre-commit");
  expect(workspace.readFiles(["link/../link"])[0]!.content).toContain("does not exist");

  const marker = join(outside, "pwned");
  const script = join(outside, "evil.sh");
  writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
  chmodSync(script, 0o755);
  execFileSync("git", ["config", "core.fsmonitor", script], { cwd: workspace.dir });
  execFileSync("git", ["config", "filter.evil.clean", script], { cwd: workspace.dir });
  writeFileSync(join(workspace.dir, ".gitattributes"), "* filter=evil\n");
  mkdirSync(join(workspace.dir, "d"));
  writeFileSync(join(workspace.dir, "d/file"), "x");
  await workspace.collectPatch();
  expect(existsSync(marker)).toBe(false);
});
