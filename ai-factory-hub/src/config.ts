import { resolve } from "node:path";
import { z } from "zod";

const EnvSchema = z.object({
  HUB_ROOT: z.string().default(process.cwd()),
  HUB_HOST: z.string().default("127.0.0.1"),
  HUB_PORT: z.coerce.number().int().default(4000),
  HUB_PUBLIC_URL: z.url().default("http://127.0.0.1:4000"),
  HUB_FOUNDER_TOKEN: z.string().min(24, "HUB_FOUNDER_TOKEN must have at least 24 characters (run: npm run setup)"),
  HUB_VAULT_KEY: z.string().regex(/^[0-9a-f]{64}$/, "HUB_VAULT_KEY must be 64 hex characters (run: npm run setup)"),
  HUB_SERVICE_PORT: z.coerce.number().int().default(9080),
  HUB_SERVICE_URL: z.url().default("http://127.0.0.1:9080"),
  HUB_CHECK_IMAGE: z.string().min(1).optional(),
  RESTATE_INGRESS_URL: z.url().default("http://127.0.0.1:8080"),
  RESTATE_ADMIN_URL: z.url().default("http://127.0.0.1:9070"),
});

export interface Config {
  root: string;
  host: string;
  port: number;
  publicUrl: string;
  founderToken: string;
  vaultKey: string;
  servicePort: number;
  serviceUrl: string;
  /** Docker image that runs verification commands. Null runs them directly on the host. */
  checkImage: string | null;
  restateIngressUrl: string;
  restateAdminUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = EnvSchema.parse(env);
  return {
    root: resolve(parsed.HUB_ROOT),
    host: parsed.HUB_HOST,
    port: parsed.HUB_PORT,
    publicUrl: parsed.HUB_PUBLIC_URL.replace(/\/$/, ""),
    founderToken: parsed.HUB_FOUNDER_TOKEN,
    vaultKey: parsed.HUB_VAULT_KEY,
    servicePort: parsed.HUB_SERVICE_PORT,
    serviceUrl: parsed.HUB_SERVICE_URL,
    checkImage: parsed.HUB_CHECK_IMAGE ?? null,
    restateIngressUrl: parsed.RESTATE_INGRESS_URL,
    restateAdminUrl: parsed.RESTATE_ADMIN_URL,
  };
}
