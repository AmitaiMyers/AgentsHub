import { statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { childEnv } from "../core/process.ts";
import type { ToolConnector } from "../core/registry.ts";
import type { Vault } from "../core/vault.ts";

export interface PluginContext {
  hubRoot: string;
}
export interface PluginTool {
  name: string;
  description: string;
  inputSchema: z.ZodType;
  execute: (args: any, context: PluginContext) => Promise<string>;
}
export interface ToolInfo {
  name: string;
  description: string;
  inputSchema: unknown;
}
export interface ToolResult {
  isError: boolean;
  text: string;
}

const PluginModuleSchema = z.object({ tools: z.array(z.custom<PluginTool>((t) => typeof (t as PluginTool).execute === "function")).min(1) });

/**
 * Outbound tools: external MCP servers and local TypeScript plugins behind one interface.
 * Callers must pass the guardrail first (see core/tool-call.ts).
 */
export class ToolSources {
  private readonly root: string;
  private readonly vault: Vault;
  /** Connections stay open because servers such as Playwright keep state between calls. */
  private readonly clients = new Map<string, Promise<Client>>();

  constructor(root: string, vault: Vault) {
    this.root = root;
    this.vault = vault;
  }

  async list(connector: ToolConnector): Promise<ToolInfo[]> {
    if (connector.transport === "ts_plugin") {
      const tools = await this.loadPlugin(connector.module);
      return tools.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.inputSchema) }));
    }
    const { tools } = await (await this.connect(connector)).listTools();
    return tools.map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));
  }

  async call(connector: ToolConnector, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    if (connector.transport === "ts_plugin") {
      const found = (await this.loadPlugin(connector.module)).find((t) => t.name === tool);
      if (found === undefined) return { isError: true, text: `Plugin '${connector.id}' has no tool '${tool}'` };
      const parsed = found.inputSchema.safeParse(args);
      if (!parsed.success) return { isError: true, text: z.prettifyError(parsed.error) };
      return { isError: false, text: await found.execute(parsed.data, { hubRoot: this.root }) };
    }
    const result = await (await this.connect(connector)).callTool({ name: tool, arguments: args });
    const text = result.content.map((block) => (block.type === "text" ? block.text : JSON.stringify(block))).join("\n");
    return { isError: result.isError === true, text };
  }

  async close(): Promise<void> {
    const open = await Promise.allSettled(this.clients.values());
    this.clients.clear();
    await Promise.all(open.flatMap((c) => (c.status === "fulfilled" ? [c.value.close()] : [])));
  }

  private connect(connector: Exclude<ToolConnector, { transport: "ts_plugin" }>): Promise<Client> {
    const key = JSON.stringify(connector); // an edited manifest entry gets a fresh connection
    const existing = this.clients.get(key);
    if (existing !== undefined) return existing;
    const client = new Client({ name: "ai-factory-hub", version: "3.0.0" });
    const forget = () => this.clients.delete(key);
    client.onclose = forget;
    const connecting = client.connect(this.transportFor(connector)).then(() => client);
    connecting.catch(forget);
    this.clients.set(key, connecting);
    return connecting;
  }

  private transportFor(connector: Exclude<ToolConnector, { transport: "ts_plugin" }>): Transport {
    if (connector.transport === "streamable_http") {
      const headers: Record<string, string> =
        connector.secret_ref === undefined ? {} : { authorization: `Bearer ${this.vault.resolve(connector.secret_ref)}` };
      return new StreamableHTTPClientTransport(new URL(connector.url), { requestInit: { headers } });
    }
    const [command, ...args] = connector.command;
    const secrets = Object.entries(connector.env_secrets).map(([name, ref]) => [name, this.vault.resolve(ref)] as const);
    return new StdioClientTransport({ command: command!, args, cwd: this.root, env: { ...childEnv(), ...Object.fromEntries(secrets) } });
  }

  /** The modification time in the URL makes Node load an edited plugin again (hot reload). */
  private async loadPlugin(module: string): Promise<PluginTool[]> {
    const path = resolve(this.root, module);
    const loaded: unknown = await import(`${pathToFileURL(path).href}?v=${Math.trunc(statSync(path).mtimeMs)}`);
    return PluginModuleSchema.parse(loaded).tools;
  }
}
