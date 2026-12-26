import { accessSync, constants, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, join } from "node:path";
import type { Config } from "../config.ts";
import { ToolSources } from "../drivers/tools.ts";
import { buildPolicy, evaluateGuardrailHook, type HookDecision } from "./guardrail.ts";
import { Knowledge } from "./knowledge.ts";
import { Registry, type Connector } from "./registry.ts";
import { Store } from "./store.ts";
import { Vault } from "./vault.ts";

/** Everything the workflows, drivers and interfaces share. Created once at startup. */
export class Hub {
  readonly config: Config;
  readonly registry: Registry;
  readonly vault: Vault;
  readonly store: Store;
  readonly knowledge: Knowledge;
  readonly tools: ToolSources;
  /** /mcp tokens for CLI sessions. In memory on purpose: they die with the process that spawned the CLI. */
  private readonly sessionTokens = new Map<string, string>();

  constructor(config: Config) {
    this.config = config;
    this.knowledge = new Knowledge(config.root);
    this.registry = new Registry(join(config.root, "hub.connectors.yaml"), process.env);
    this.vault = new Vault(join(config.root, "vault", "secrets.enc"), config.vaultKey);
    this.store = new Store(join(config.root, ".hub", "audit.db"));
    this.tools = new ToolSources(config.root, this.vault);
  }

  guard(toolName: string, args: Record<string, unknown>): HookDecision {
    const policy = buildPolicy(this.config.root, this.registry.current(), (text) => this.vault.findLeak(text));
    return evaluateGuardrailHook(policy, toolName, args);
  }

  sessionTokenFor(connectorId: string): string {
    const existing = this.sessionTokens.get(connectorId);
    if (existing !== undefined) return existing;
    const token = randomBytes(32).toString("hex");
    this.sessionTokens.set(connectorId, token);
    return token;
  }

  sessionTokenOwners(): ReadonlyMap<string, string> {
    return this.sessionTokens;
  }

  /** What a connector still needs before it can be used (empty means ready). */
  missingSetup(connector: Connector): string[] {
    const missing = secretRefs(connector).filter((ref) => !this.vault.has(ref)).map((ref) => `missing secret ${ref}`);
    if (connector.driver === "cli_subprocess" && !isExecutable(connector.command[0]!))
      missing.push(`command '${connector.command[0]}' is not installed`);
    if (connector.driver === "async_channel" && connector.channel === "email_bridge" && connector.from === undefined)
      missing.push("missing 'from' address");
    return missing;
  }
}

function secretRefs(connector: Connector): string[] {
  switch (connector.driver) {
    case "cli_subprocess":
      return [];
    case "api_model":
      return connector.secret_ref === undefined ? [] : [connector.secret_ref];
    case "hub_mcp_pull":
      return [connector.token_ref];
    case "async_channel":
      return [connector.secret_ref, connector.inbound_token_ref];
    case "mcp_client":
      if (connector.transport === "stdio") return Object.values(connector.env_secrets);
      return connector.transport === "streamable_http" && connector.secret_ref !== undefined ? [connector.secret_ref] : [];
  }
}

function isExecutable(command: string): boolean {
  const candidates = isAbsolute(command)
    ? [command]
    : (process.env["PATH"] ?? "").split(delimiter).map((dir) => join(dir, command));
  return candidates.some((path) => {
    if (!existsSync(path)) return false;
    // accessSync only reports through exceptions
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}
