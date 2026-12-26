import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { z } from "zod";
import { HubError } from "./errors.ts";

export const BucketSchema = z.enum(["ALWAYS_DO", "ASK_FIRST", "NEVER_DO"]);
export type Bucket = z.infer<typeof BucketSchema>;

const SecretRefSchema = z.string().regex(/^vault:\/\/[A-Z][A-Z0-9_]*$/, "must look like vault://MY_SECRET");
const IdSchema = z.string().regex(/^[a-z][a-z0-9_]*$/, "must be lower_snake_case");

const QuotaPoolSchema = z.discriminatedUnion("billing", [
  z.strictObject({ billing: z.literal("flat_subscription"), cooldown_minutes: z.number().positive() }),
  z.strictObject({ billing: z.literal("consumer_free"), cooldown_minutes: z.number().positive() }),
  z.strictObject({ billing: z.literal("consumer_beta"), cooldown_minutes: z.number().positive() }),
  z.strictObject({ billing: z.literal("local_free"), cooldown_minutes: z.number().positive() }),
  z.strictObject({
    billing: z.literal("pay_per_token"),
    daily_usd_cap: z.number().positive(),
    /** Used when the provider answers 429 without a retry-after header. */
    cooldown_minutes: z.number().positive().default(1),
  }),
]);
export type QuotaPoolConfig = z.infer<typeof QuotaPoolSchema>;

/** Already-paid subscriptions first, free consumer tiers second, metered or local fallbacks last. */
export const BILLING_PRIORITY: Record<QuotaPoolConfig["billing"], number> = {
  flat_subscription: 1,
  consumer_free: 2,
  consumer_beta: 2,
  local_free: 3,
  pay_per_token: 3,
};

const workerFields = {
  id: IdSchema,
  vendor: z.string().min(1),
  quota_pool: IdSchema,
  lane: z.enum(["strict", "normalized"]),
  capabilities: z.array(IdSchema).min(1),
};

const CliConnectorSchema = z.strictObject({
  ...workerFields,
  driver: z.literal("cli_subprocess"),
  /** The prompt replaces {{prompt}}. When no argument contains it, the prompt goes to stdin. */
  command: z.array(z.string()).min(1),
  env_passthrough: z.array(z.string()).default([]),
  timeout_minutes: z.number().positive().max(120).default(45),
});

const ApiConnectorSchema = z.strictObject({
  ...workerFields,
  driver: z.literal("api_model"),
  protocol: z.enum(["openai_responses", "openai_compatible", "google_genai", "anthropic_messages"]),
  model: z.string().min(1),
  base_url: z.url().optional(),
  secret_ref: SecretRefSchema.optional(),
  mcp_tunnel_id: z.string().min(1).optional(),
  max_output_tokens: z.number().int().positive().default(16_000),
  pricing: z
    .strictObject({ input_usd_per_mtok: z.number().nonnegative(), output_usd_per_mtok: z.number().nonnegative() })
    .optional(),
});

const PullConnectorSchema = z.strictObject({
  ...workerFields,
  driver: z.literal("hub_mcp_pull"),
  /** Bearer token this agent presents to /mcp. */
  token_ref: SecretRefSchema,
  reply_timeout_minutes: z.number().positive().default(720),
});

const AsyncConnectorSchema = z.strictObject({
  ...workerFields,
  driver: z.literal("async_channel"),
  channel: z.enum(["email_bridge", "telegram_bridge"]),
  target: z.string().min(1),
  /** SMTP URL (email) or bot token (Telegram). */
  secret_ref: SecretRefSchema,
  /** Shared secret the inbound bridge presents to /hooks. */
  inbound_token_ref: SecretRefSchema,
  from: z.string().min(1).optional(),
  api_base_url: z.url().default("https://api.telegram.org"),
  guardrail_bucket: BucketSchema,
  reply_timeout_minutes: z.number().positive().default(1440),
});

const toolSourceFields = {
  id: IdSchema,
  driver: z.literal("mcp_client"),
  guardrail_bucket: BucketSchema,
  tool_overrides: z.record(z.string(), BucketSchema).default({}),
};

const ToolConnectorSchema = z.discriminatedUnion("transport", [
  z.strictObject({
    ...toolSourceFields,
    transport: z.literal("stdio"),
    command: z.array(z.string()).min(1),
    env_secrets: z.record(z.string(), SecretRefSchema).default({}),
  }),
  z.strictObject({
    ...toolSourceFields,
    transport: z.literal("streamable_http"),
    url: z.url(),
    secret_ref: SecretRefSchema.optional(),
  }),
  z.strictObject({ ...toolSourceFields, transport: z.literal("ts_plugin"), module: z.string().min(1) }),
]);

const ConnectorSchema = z.discriminatedUnion("driver", [
  CliConnectorSchema,
  ApiConnectorSchema,
  PullConnectorSchema,
  AsyncConnectorSchema,
  ToolConnectorSchema,
]);

export type CliConnector = z.infer<typeof CliConnectorSchema>;
export type ApiConnector = z.infer<typeof ApiConnectorSchema>;
export type PullConnector = z.infer<typeof PullConnectorSchema>;
export type AsyncConnector = z.infer<typeof AsyncConnectorSchema>;
export type ToolConnector = z.infer<typeof ToolConnectorSchema>;
export type Connector = z.infer<typeof ConnectorSchema>;
/** A connector that produces work and can be routed to (everything except tool sources). */
export type WorkerConnector = Exclude<Connector, ToolConnector>;

const ManifestSchema = z
  .strictObject({ quota_pools: z.record(IdSchema, QuotaPoolSchema), connectors: z.array(ConnectorSchema).min(1) })
  .superRefine((manifest, ctx) => {
    const fail = (index: number, field: string, message: string) =>
      ctx.addIssue({ code: "custom", path: ["connectors", index, field], message });
    const seen = new Set<string>();
    manifest.connectors.forEach((connector, index) => {
      if (seen.has(connector.id)) fail(index, "id", `duplicate connector id '${connector.id}'`);
      seen.add(connector.id);
      if (connector.driver === "mcp_client") return;
      const pool = manifest.quota_pools[connector.quota_pool];
      if (pool === undefined) {
        fail(index, "quota_pool", `unknown quota pool '${connector.quota_pool}'`);
        return;
      }
      if (connector.driver === "api_model") {
        if (connector.protocol === "openai_compatible" && connector.base_url === undefined)
          fail(index, "base_url", "openai_compatible connectors need a base_url");
        if (pool.billing === "pay_per_token" && connector.pricing === undefined)
          fail(index, "pricing", "pay_per_token connectors need pricing, or the daily cap cannot be enforced");
      } else if (pool.billing === "pay_per_token") {
        fail(index, "quota_pool", "only api_model connectors can use a pay_per_token pool");
      }
    });
  });
export type Manifest = z.infer<typeof ManifestSchema>;

/** Replaces "{{env.NAME}}" values. An unset variable removes the key, so optional fields stay optional. */
function substituteEnv(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") {
    const match = /^\{\{env\.(\w+)\}\}$/.exec(value);
    return match === null ? value : env[match[1]!];
  }
  if (Array.isArray(value)) return value.map((item) => substituteEnv(item, env));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => [key, substituteEnv(item, env)] as const)
        .filter(([, item]) => item !== undefined),
    );
  }
  return value;
}

type ParseResult = { ok: true; manifest: Manifest } | { ok: false; error: string };

export function parseManifest(source: string, env: NodeJS.ProcessEnv): ParseResult {
  const document = parseDocument(source);
  if (document.errors.length > 0) return { ok: false, error: document.errors.map((e) => e.message).join("\n") };
  const result = ManifestSchema.safeParse(substituteEnv(document.toJS(), env));
  return result.success ? { ok: true, manifest: result.data } : { ok: false, error: z.prettifyError(result.error) };
}

export function isWorker(connector: Connector): connector is WorkerConnector {
  return connector.driver !== "mcp_client";
}

export function requirePool(manifest: Manifest, poolId: string): QuotaPoolConfig {
  const pool = manifest.quota_pools[poolId];
  if (pool === undefined) throw new HubError(404, `Unknown quota pool '${poolId}'`);
  return pool;
}

/**
 * Hot-reloaded view of hub.connectors.yaml. A broken file stops startup; a broken edit while
 * running keeps the last valid manifest and is reported through `reloadError`.
 */
export class Registry {
  readonly path: string;
  reloadError: string | null = null;
  private readonly env: NodeJS.ProcessEnv;
  private manifest: Manifest;
  private loadedMtime: number;

  constructor(path: string, env: NodeJS.ProcessEnv) {
    this.path = path;
    this.env = env;
    this.loadedMtime = statSync(path).mtimeMs;
    const result = parseManifest(readFileSync(path, "utf8"), env);
    if (!result.ok) throw new Error(`Invalid ${path}:\n${result.error}`);
    this.manifest = result.manifest;
  }

  current(): Manifest {
    const mtime = statSync(this.path).mtimeMs;
    if (mtime !== this.loadedMtime) {
      this.loadedMtime = mtime;
      const result = parseManifest(readFileSync(this.path, "utf8"), this.env);
      if (result.ok) this.manifest = result.manifest;
      this.reloadError = result.ok ? null : result.error;
    }
    return this.manifest;
  }

  source(): string {
    return readFileSync(this.path, "utf8");
  }

  save(source: string): void {
    const result = parseManifest(source, this.env);
    if (!result.ok) throw new HubError(400, result.error);
    writeFileSync(`${this.path}.tmp`, source);
    renameSync(`${this.path}.tmp`, this.path);
  }

  requireConnector(id: string): Connector {
    const connector = this.current().connectors.find((c) => c.id === id);
    if (connector === undefined) throw new HubError(404, `Unknown connector '${id}'`);
    return connector;
  }
}
