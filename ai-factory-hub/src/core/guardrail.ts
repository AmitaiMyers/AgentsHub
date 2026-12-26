import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Bucket, Manifest } from "./registry.ts";

export interface HookDecision {
  allowed: boolean;
  bucket: Bucket;
  reason: string;
}

export interface GuardrailPolicy {
  root: string;
  buckets: ReadonlyMap<string, Bucket>;
  /** Default bucket for every tool of a connector, keyed by connector id. */
  connectorBuckets: ReadonlyMap<string, Bucket>;
  findLeak: (text: string) => string | null;
}

/** API calls whose worst-case price is above this need founder approval. */
export const ASK_FIRST_API_USD = 5;

const HUB_TOOL_BUCKETS: ReadonlyArray<readonly [string, Bucket]> = [
  ["hub_claim_task", "ALWAYS_DO"],
  ["hub_get_context", "ALWAYS_DO"],
  ["hub_submit_result", "ALWAYS_DO"],
  ["hub_list_tools", "ALWAYS_DO"],
  ["hub_get_tool_result", "ALWAYS_DO"],
  ["driver.cli_subprocess", "ALWAYS_DO"],
  ["driver.api_model", "ALWAYS_DO"],
  ["driver.api_model.expensive", "ASK_FIRST"],
  ["driver.hub_mcp_pull", "ALWAYS_DO"],
  ["db_drop_table", "NEVER_DO"],
];

const PROTECTED_DIRS = ["protected", "vault", "src/core", ".hub"];
const PROTECTED_FILES = new Set([".env", "secrets.enc", "audit.db", "hub.connectors.yaml"]);
const PATH_KEY = /path|file|dir|cwd|uri|root/i;

export function buildPolicy(root: string, manifest: Manifest, findLeak: GuardrailPolicy["findLeak"]): GuardrailPolicy {
  const buckets = new Map<string, Bucket>(HUB_TOOL_BUCKETS);
  const connectorBuckets = new Map<string, Bucket>();
  for (const connector of manifest.connectors) {
    if (connector.driver === "async_channel") buckets.set(`driver.async_channel.${connector.id}`, connector.guardrail_bucket);
    if (connector.driver !== "mcp_client") continue;
    connectorBuckets.set(connector.id, connector.guardrail_bucket);
    for (const [tool, bucket] of Object.entries(connector.tool_overrides)) buckets.set(`${connector.id}.${tool}`, bucket);
  }
  return { root, buckets, connectorBuckets, findLeak };
}

/** Deterministic pre-tool hook. Unknown tools, protected paths and secret values are always blocked. */
export function evaluateGuardrailHook(policy: GuardrailPolicy, toolName: string, args: Record<string, unknown>): HookDecision {
  const bucket = policy.buckets.get(toolName) ?? policy.connectorBuckets.get(toolName.split(".")[0]!);
  if (bucket === undefined) return block(`Default-deny unregistered tool: ${toolName}`);

  const leaked = policy.findLeak(JSON.stringify(args));
  if (leaked !== null) return block(`Arguments contain the value of secret ${leaked}`);

  const protectedArg = stringLeaves(args).find(
    ({ key, value }) => looksLikePath(key, value) && isProtectedPath(policy.root, value),
  );
  if (protectedArg !== undefined) return block(`Protected path blocked: ${protectedArg.value}`);

  if (bucket === "ALWAYS_DO") return { allowed: true, bucket, reason: "Autopilot permitted." };
  if (bucket === "ASK_FIRST") return { allowed: false, bucket, reason: "Suspended for founder approval." };
  return block(`Explicit NEVER_DO policy: ${toolName}`);
}

export function isProtectedPath(root: string, candidate: string): boolean {
  const path = candidate.startsWith("file://") ? fileURLToPath(candidate) : candidate;
  const requested = resolve(root, path);
  const real = realPath(requested);
  const realRoot = realPath(root);
  return [requested, real].some(
    (abs) =>
      PROTECTED_FILES.has(basename(abs)) ||
      PROTECTED_DIRS.some((dir) => isInside(join(root, dir), abs) || isInside(join(realRoot, dir), abs)),
  );
}

export function isInside(dir: string, path: string): boolean {
  return path === dir || path.startsWith(dir + sep);
}

/** Resolves symlinks in the longest existing prefix, so paths that do not exist yet are still checked. */
export function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent), basename(path));
}

function looksLikePath(key: string, value: string): boolean {
  if (value.length > 4096 || value.includes("\n")) return false;
  if (/^https?:\/\//.test(value)) return false;
  return PATH_KEY.test(key) || value.includes("/") || value.startsWith(".");
}

function stringLeaves(value: unknown, key = ""): { key: string; value: string }[] {
  if (typeof value === "string") return [{ key, value }];
  if (Array.isArray(value)) return value.flatMap((item) => stringLeaves(item, key));
  if (typeof value === "object" && value !== null) return Object.entries(value).flatMap(([k, v]) => stringLeaves(v, k));
  return [];
}

function block(reason: string): HookDecision {
  return { allowed: false, bucket: "NEVER_DO", reason };
}
