import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { buildPolicy, evaluateGuardrailHook } from "../../src/core/guardrail.ts";
import { Knowledge } from "../../src/core/knowledge.ts";
import { parseManifest, Registry, type Manifest } from "../../src/core/registry.ts";
import { rankConnectors, type RouteRequest } from "../../src/core/router.ts";
import { Store } from "../../src/core/store.ts";
import { Vault } from "../../src/core/vault.ts";
import { requireSupportedPlatform } from "../../src/platform.ts";

const PROJECT = resolve(import.meta.dirname, "../..");
const temp = () => mkdtempSync(join(tmpdir(), "hub-unit-"));
const shippedYaml = readFileSync(join(PROJECT, "hub.connectors.yaml"), "utf8");

function manifestOf(source: string, env: NodeJS.ProcessEnv = {}): Manifest {
  const result = parseManifest(source, env);
  if (!result.ok) throw new Error(result.error);
  return result.manifest;
}
const shipped = manifestOf(shippedYaml);

// --- guardrail ---

const root = temp();
mkdirSync(join(root, "protected"));
mkdirSync(join(root, "sandbox"));
symlinkSync(join(root, "protected"), join(root, "sandbox", "innocent"));
const guard = (tool: string, args: Record<string, unknown> = {}) =>
  evaluateGuardrailHook(buildPolicy(root, shipped, (text) => (text.includes("s3cret-value") ? "MY_KEY" : null)), tool, args);

test("buckets come from the policy table, the connector and its overrides", () => {
  expect(guard("hub_claim_task")).toMatchObject({ allowed: true, bucket: "ALWAYS_DO" });
  expect(guard("mcp_playwright.browser_navigate")).toMatchObject({ allowed: true });
  expect(guard("mcp_playwright.browser_run_code_unsafe")).toMatchObject({ allowed: false, bucket: "NEVER_DO" });
  expect(guard("mcp_github.create_issue")).toMatchObject({ allowed: false, bucket: "ASK_FIRST" });
  expect(guard("driver.async_channel.instinct")).toMatchObject({ bucket: "ASK_FIRST" });
  expect(guard("db_drop_table")).toMatchObject({ bucket: "NEVER_DO" });
});

test.each(["rm_rf", "constructor", "toString", "__proto__", "claude_code.anything"])("unregistered tool %s is denied", (tool) => {
  expect(guard(tool)).toMatchObject({ allowed: false, reason: `Default-deny unregistered tool: ${tool}` });
});

test.each([
  { targetPath: "protected/rules.md" },
  { nested: { list: ["./sandbox/../vault/secrets.enc"] } },
  { url: "file:///srv/.env" },
  { path: "sandbox/innocent/new-file.md" },
  { filename: "hub.connectors.yaml" },
])("protected path is blocked: %o", (args) => {
  expect(guard("mcp_playwright.browser_navigate", args)).toMatchObject({ allowed: false, bucket: "NEVER_DO" });
});

test("ordinary arguments pass and secret values never do", () => {
  expect(guard("mcp_playwright.browser_navigate", { url: "https://example.com/vault/", text: "open the vault" }).allowed).toBe(true);
  expect(guard("mcp_playwright.browser_type", { text: "my s3cret-value" }).reason).toContain("MY_KEY");
});

const hook = (tool_name: string, tool_input: Record<string, unknown>, stdin?: string) =>
  spawnSync(process.execPath, ["--no-warnings", join(PROJECT, "src/hooks/claude-pre-tool-use.ts")], {
    input: stdin ?? JSON.stringify({ tool_name, tool_input }),
    env: { PATH: process.env["PATH"], HOME: "/root", HUB_ROOT: PROJECT, HUB_SANDBOX: join(root, "sandbox") },
  }).status;

test("the Claude Code hook confines file tools to the sandbox and fails closed", () => {
  expect(hook("Write", { file_path: join(root, "sandbox/src/core/app.ts") })).toBe(0);
  expect(hook("Bash", { command: "npm test" })).toBe(0);
  expect(hook("Read", { file_path: "~/.ssh/id_ed25519" })).toBe(2);
  expect(hook("Edit", { file_path: "innocent/rules.md" })).toBe(2);
  expect(hook("Write", { file_path: ".env" })).toBe(2);
  expect(hook("Bash", { command: "cat ../../vault/secrets.enc" })).toBe(2);
  expect(hook("", {}, "not json")).toBe(2);
});

// --- registry ---

test("env placeholders are filled in or dropped", () => {
  const tunnel = (env: NodeJS.ProcessEnv) => {
    const connector = manifestOf(shippedYaml, env).connectors.find((c) => c.id === "openai_responses_api")!;
    return connector.driver === "api_model" ? connector.mcp_tunnel_id : null;
  };
  expect(tunnel({})).toBeUndefined();
  expect(tunnel({ OPENAI_MCP_TUNNEL_ID: "tunnel_1" })).toBe("tunnel_1");
});

test.each([
  ["duplicate connector id", (y: string) => y.replace("id: openai_codex", "id: claude_code")],
  ["unknown quota pool", (y: string) => y.replace("quota_pool: muse_pool", "quota_pool: nope")],
  ["need pricing", (y: string) => y.replace(/ {4}pricing: .*\n/, "")],
  ["Unrecognized key", (y: string) => y.replace("vendor: meta", "vendor: meta\n    vender: typo")],
])("a manifest is rejected: %s", (message, breakIt) => {
  const result = parseManifest(breakIt(shippedYaml), {});
  expect(result.ok ? "" : result.error).toContain(message);
});

test("a broken edit keeps the last valid manifest and reports the error", () => {
  const path = join(temp(), "hub.connectors.yaml");
  writeFileSync(path, shippedYaml);
  const registry = new Registry(path, {});
  registry["loadedMtime"] = 0;
  writeFileSync(path, "connectors: [");
  expect(registry.current().connectors.length).toBe(shipped.connectors.length);
  expect(registry.reloadError).not.toBeNull();
  registry.save(shippedYaml.replace("id: muse_code", "id: muse_two"));
  registry["loadedMtime"] = 0;
  expect(registry.current().connectors.some((c) => c.id === "muse_two")).toBe(true);
  expect(registry.reloadError).toBeNull();
});

// --- routing with the shipped manifest ---

const rank = (req: Partial<RouteRequest>) =>
  rankConnectors(shipped, { category: "surgical_code", requiresStrictJson: true, excludeVendor: null, excludeConnectorIds: [], ...req }, () => []);
const ids = (req: Partial<RouteRequest>) => rank(req).eligible.map((c) => c.id);

test("subscriptions come before metered APIs, in manifest order", () => {
  expect(ids({})).toEqual(["claude_code", "openai_codex", "muse_code", "openai_responses_api", "anthropic_api", "local_ollama_qwen"]);
});
test("the critic never shares the producer's vendor", () => {
  expect(ids({ category: "cross_model_critic", excludeVendor: "anthropic" })).toEqual(["openai_codex", "muse_code", "openai_responses_api", "gemini_api"]);
});
test("strict work skips Lane B, loose work prefers it when it is cheaper", () => {
  expect(ids({ category: "workspace_research_docs" })).toEqual(["gemini_api"]);
  expect(ids({ category: "workspace_research_docs", requiresStrictJson: false })).toEqual(["claude_duet", "gemini_tasks", "gemini_api"]);
});
test("connectors that are not set up are skipped with the reason", () => {
  const { eligible, skipped } = rankConnectors(
    shipped, { category: "real_world_errand", requiresStrictJson: false, excludeVendor: null, excludeConnectorIds: [] }, () => ["missing secret vault://X"],
  );
  expect(eligible).toEqual([]);
  expect(skipped).toEqual([{ connectorId: "instinct", reason: "missing secret vault://X" }]);
});

// --- vault and store ---

test("the vault encrypts, redacts and rejects a wrong key", () => {
  const path = join(temp(), "vault/secrets.enc");
  const vault = new Vault(path, "11".repeat(32));
  vault.set("API_KEY", 'sk-"quoted"-123');
  expect(readFileSync(path, "utf8")).not.toContain("quoted");
  expect(new Vault(path, "11".repeat(32)).resolve("vault://API_KEY")).toBe('sk-"quoted"-123');
  expect(vault.findLeak(JSON.stringify({ a: 'x sk-"quoted"-123' }))).toBe("API_KEY");
  expect(vault.redact('key sk-"quoted"-123.')).toBe("key [vault://API_KEY].");
  expect(() => new Vault(path, "22".repeat(32))).toThrow();
});

test("artifacts, verdicts and the audit ledger cannot be changed or deleted", () => {
  const store = new Store(join(temp(), "audit.db"));
  const ref = store.putArtifact("artifact", { a: 1 });
  expect(store.putArtifact("artifact", { a: 1 })).toBe(ref);
  store.audit({ event: "X" });
  store.addPassingVerdict(ref, "p", "c");
  for (const table of ["artifacts", "audit", "verdicts"]) {
    expect(() => store["db"].exec(`DELETE FROM ${table}`)).toThrow("append-only");
    expect(() => store["db"].exec(`UPDATE ${table} SET rowid = rowid`)).toThrow("append-only");
  }
});

// --- Windows ---

test("skills saved with Windows line endings still load", () => {
  const root = temp();
  for (const name of ["HUB.md", "skills", "kb"]) cpSync(join(PROJECT, name), join(root, name), { recursive: true });
  const file = join(root, "skills", "critic_v2.md");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
  expect(new Knowledge(root).skillFor("cross_model_critic")).toMatchObject({ file: "critic_v2.md", version: 2 });
});

test("Windows is refused with a pointer to WSL", () => {
  expect(() => requireSupportedPlatform("win32")).toThrow("WSL");
  expect(() => requireSupportedPlatform("linux")).not.toThrow();
});
