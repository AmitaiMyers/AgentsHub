import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { Config } from "../../src/config.ts";
import type { MicroSpec, SpecNode } from "../../src/core/contracts.ts";
import { startHub, type RunningHub } from "../../src/server.ts";

const PROJECT = resolve(import.meta.dirname, "../..");
const FAKE_AGENT = join(PROJECT, "tests/fixtures/fake-agent.mjs");
export const FOUNDER_TOKEN = "founder-token-for-tests-only";
export const DUET_TOKEN = "duet-token-for-tests-only";
export const BRIDGE_TOKEN = "bridge-token-for-tests-only";

export async function until<T>(probe: () => Promise<T | null | undefined | false>, what: string, timeoutMs = 45_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null && value !== undefined && value !== false) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, () => new Promise<ReturnType<typeof createTcpServer>>((r) => {
      const server = createTcpServer().listen(0, "127.0.0.1", () => r(server));
    })),
  );
  const ports = servers.map((s) => (s.address() as AddressInfo).port);
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  return ports;
}

export function specNode(node: Partial<SpecNode> & Pick<SpecNode, "id" | "category" | "instructions">): SpecNode {
  return {
    title: node.id, lane: "strict", depends_on: [], rubric: [{ id: "correct", criterion: "The greeting is friendly" }],
    output_fields: [], context_paths: [], checks: [], max_attempts: 2, ...node,
  };
}

/** A real Restate server, the real hub, fake vendor CLIs, and one HTTP server faking the model and Telegram APIs. */
export class TestBed {
  readonly root: string;
  readonly state: string;
  readonly telegram: { chat_id: string; text: string }[] = [];
  /** Answers of the fake OpenAI-compatible model, chosen by a word in the prompt. */
  modelReply: (prompt: string) => unknown = () => ({});
  running!: RunningHub;
  config!: Config;
  private restate!: ChildProcess;
  private fakes!: Server;

  constructor() {
    mkdirSync(join(PROJECT, ".test-tmp"), { recursive: true });
    this.root = mkdtempSync(join(PROJECT, ".test-tmp/hub-"));
    this.state = join(this.root, "state");
    mkdirSync(this.state);
    for (const name of ["HUB.md", "skills", "kb", "plugins"]) cpSync(join(PROJECT, name), join(this.root, name), { recursive: true });
  }

  async start(): Promise<void> {
    const [http, service, ingress, admin, node, fakes] = (await freePorts(6)) as [number, number, number, number, number, number];
    this.fakes = createServer(async (req, res) => {
      const body = (await json(req)) as any;
      const isTelegram = req.url!.startsWith("/bot");
      if (isTelegram) this.telegram.push(body);
      const content = isTelegram ? null : JSON.stringify(this.modelReply(body.messages[0].content));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(isTelegram ? { ok: true } : { choices: [{ message: { content } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } }));
    }).listen(fakes, "127.0.0.1");
    writeFileSync(join(this.root, "hub.connectors.yaml"), this.manifest(fakes));

    this.restate = spawn(join(PROJECT, "node_modules/.bin/restate-server"), ["--base-dir", join(this.root, "restate"), "--node-name", "test"], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env, DO_NOT_TRACK: "1",
        RESTATE_BIND_ADDRESS: `127.0.0.1:${node}`,
        RESTATE_INGRESS__BIND_ADDRESS: `127.0.0.1:${ingress}`,
        RESTATE_ADMIN__BIND_ADDRESS: `127.0.0.1:${admin}`,
      },
    });
    const healthy = (url: string) => fetch(url).then((r) => r.ok, () => false);
    await until(() => healthy(`http://127.0.0.1:${admin}/health`), "Restate admin");
    await until(() => healthy(`http://127.0.0.1:${ingress}/restate/health`), "Restate ingress");
    this.config = {
      root: this.root, host: "127.0.0.1", port: http, publicUrl: `http://127.0.0.1:${http}`, founderToken: FOUNDER_TOKEN,
      vaultKey: "ab".repeat(32), servicePort: service, serviceUrl: `http://127.0.0.1:${service}`, checkImage: null,
      restateIngressUrl: `http://127.0.0.1:${ingress}`, restateAdminUrl: `http://127.0.0.1:${admin}`,
    };
    this.running = await startHub(this.config);
    const { vault } = this.running.hub;
    vault.set("DUET_TOKEN", DUET_TOKEN);
    vault.set("BRIDGE_TOKEN", BRIDGE_TOKEN);
    vault.set("TELEGRAM_TOKEN", "123456:telegram-test");
  }

  async restartHub(): Promise<void> {
    await this.running.stop();
    this.running = await startHub(this.config);
  }

  async stop(): Promise<void> {
    await this.running.stop();
    process.kill(-this.restate.pid!, "SIGKILL");
    this.fakes.close();
    rmSync(this.root, { recursive: true, force: true });
  }

  setMode(cli: "claude" | "codex" | "muse", mode: "ok" | "rate_limited" | "crash"): void {
    writeFileSync(join(this.state, `${cli}.mode`), mode);
  }
  calls(): string[] {
    return readFileSync(join(this.state, "calls.log"), "utf8").trim().split("\n");
  }

  async api<T = any>(method: string, path: string, body?: unknown, token = FOUNDER_TOKEN): Promise<{ status: number; body: T }> {
    const response = await fetch(`${this.config.publicUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T };
  }

  waitForStatus(runId: string, status: string): Promise<any> {
    return until(async () => {
      const { body } = await this.api("GET", `/api/runs/${runId}`);
      if (body.status === "FAILED" && status !== "FAILED") throw new Error(`Run failed: ${body.detail}`);
      return body.status === status && body;
    }, `${runId} to become ${status}`);
  }

  waitForApproval(kind: string): Promise<any> {
    return until(async () => (await this.api("GET", "/api/overview")).body.approvals.find((a: any) => a.kind === kind), `${kind} approval`);
  }

  /** Goes through goal, interview and lock, and returns the id of the executing run. */
  async launch(spec: MicroSpec, goal: Record<string, unknown> = {}): Promise<string> {
    writeFileSync(join(this.state, "spec.json"), JSON.stringify(spec));
    const { body } = await this.api("POST", "/api/runs", { goal: "Write a friendly greeting", budget_usd: 5, risk: "low", ...goal });
    await this.waitForStatus(body.id, "AWAITING_ANSWERS");
    expectOk(await this.api("POST", `/api/runs/${body.id}/answers`, { audience: "Founders" }));
    const drafted = await this.waitForStatus(body.id, "AWAITING_LOCK");
    expectOk(await this.api("POST", `/api/runs/${body.id}/lock`, drafted.spec));
    return body.id;
  }

  async mcp(token: string, path = "/mcp"): Promise<{ call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>; client: Client }> {
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(this.config.publicUrl + path), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, text: (result.content[0] as { text: string }).text };
    };
    return { call, client };
  }

  private manifest(fakePort: number): string {
    const cli = (id: string, vendor: string, dialect: string, capabilities: string, prompt: string) => `
  - { id: ${id}, vendor: ${vendor}, driver: cli_subprocess, command: ["${process.execPath}", "${FAKE_AGENT}", ${dialect}, "${this.state}"${prompt}], quota_pool: ${dialect}_pool, lane: strict, capabilities: [${capabilities}] }`;
    return `
quota_pools:
  claude_pool: { billing: flat_subscription, cooldown_minutes: 300 }
  codex_pool: { billing: flat_subscription, cooldown_minutes: 0.05 }
  muse_pool: { billing: flat_subscription, cooldown_minutes: 0.05 }
  duet_pool: { billing: flat_subscription, cooldown_minutes: 300 }
  phone_pool: { billing: consumer_beta, cooldown_minutes: 60 }
  payg: { billing: pay_per_token, daily_usd_cap: 1.00 }
connectors:${cli("claude_code", "anthropic", "claude", "planning, surgical_code, cross_model_critic", "")}${cli("openai_codex", "openai", "codex", "planning, surgical_code, cross_model_critic", "")}${cli("muse_code", "meta", "muse", "solo_work, cross_model_critic", ', "{{prompt}}"')}
  - { id: normalizer, vendor: local, driver: api_model, protocol: openai_compatible, base_url: "http://127.0.0.1:${fakePort}/v1", model: fake, max_output_tokens: 4000, pricing: { input_usd_per_mtok: 1, output_usd_per_mtok: 10 }, quota_pool: payg, lane: strict, capabilities: [lane_b_normalizer] }
  - { id: duet, vendor: anthropic, driver: hub_mcp_pull, token_ref: "vault://DUET_TOKEN", quota_pool: duet_pool, lane: normalized, capabilities: [saas_ops] }
  - { id: phone, vendor: phone, driver: async_channel, channel: telegram_bridge, target: "42", api_base_url: "http://127.0.0.1:${fakePort}", secret_ref: "vault://TELEGRAM_TOKEN", inbound_token_ref: "vault://BRIDGE_TOKEN", guardrail_bucket: ASK_FIRST, quota_pool: phone_pool, lane: normalized, capabilities: [errand] }
  - { id: kb, driver: mcp_client, transport: ts_plugin, module: plugins/kb-search.ts, guardrail_bucket: ALWAYS_DO }
  - { id: gated_kb, driver: mcp_client, transport: ts_plugin, module: plugins/kb-search.ts, guardrail_bucket: ASK_FIRST, tool_overrides: { wipe: NEVER_DO } }
`;
  }
}

export function expectOk(response: { status: number; body: unknown }): void {
  if (response.status >= 300) throw new Error(`HTTP ${response.status}: ${JSON.stringify(response.body)}`);
}
