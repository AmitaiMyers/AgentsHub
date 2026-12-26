import { randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { AnswersSchema, findSpecIssues, GoalSeedSchema, MicroSpecSchema } from "../core/contracts.ts";
import { HubError } from "../core/errors.ts";
import type { Hub } from "../core/hub.ts";
import type { Engine } from "../core/ingress.ts";
import { isWorker } from "../core/registry.ts";
import { rankConnectors } from "../core/router.ts";
import type { RunRow, RunStatus } from "../core/store.ts";
import { findHubRef } from "../drivers/async-channel.ts";
import { createHubMcpServer } from "../mcp/hub-server.ts";
import { bearerToken, identifyAgent, sameSecret } from "./auth.ts";

const DecisionSchema = z.strictObject({ approved: z.boolean(), note: z.string().default("") });
const SourceSchema = z.strictObject({ source: z.string().min(1) });
const SecretSchema = z.strictObject({ value: z.string() });
const RouteSimulationSchema = z.strictObject({
  category: z.string(),
  requires_strict_json: z.boolean(),
  exclude_vendor: z.string().nullable(),
  cooldown_pools: z.array(z.string()),
});
const InboundSchema = z.object({ text: z.string().min(1), subject: z.string().optional() });
const TelegramUpdateSchema = z.object({
  message: z.object({ text: z.string().optional(), reply_to_message: z.object({ text: z.string().optional() }).optional() }).optional(),
});

export function createApp(hub: Hub, engine: Engine): Hono {
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HubError) return c.json({ error: error.message }, error.status);
    if (error instanceof z.ZodError) return c.json({ error: z.prettifyError(error) }, 400);
    console.error(error);
    return c.json({ error: "Internal error; see the hub log" }, 500);
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.route("/api", founderApi(hub, engine));
  app.route("/hooks", inboundHooks(hub, engine));
  mountMcp(app, hub, engine);
  const dashboard = relative(process.cwd(), join(hub.config.root, "dashboard", "dist"));
  app.use("/*", serveStatic({ root: dashboard === "" ? "." : dashboard }));
  return app;
}

// --- founder dashboard API -------------------------------------------------------------------------------

function founderApi(hub: Hub, engine: Engine): Hono {
  const api = new Hono();
  api.use("*", async (c, next) => {
    const token = bearerToken(c.req.header("authorization"));
    if (token === null || !sameSecret(token, hub.config.founderToken)) throw new HubError(401, "Founder token required");
    await next();
  });

  api.get("/overview", async (c) => {
    const manifest = hub.registry.current();
    const calls = new Map(hub.store.countCallsByPool(Date.now() - 5 * 60 * 60_000).map((row) => [row.pool, row.calls]));
    const pools = await Promise.all(
      Object.entries(manifest.quota_pools).map(async ([id, config]) => ({
        id, ...config, ...(await engine.poolStatus(id)), calls_last_5h: calls.get(id) ?? 0,
      })),
    );
    return c.json({
      runs: hub.store.listRuns().map(viewRun),
      approvals: hub.store.listPendingApprovals().map((a) => ({ ...a, detail: JSON.parse(a.detail) })),
      pools,
      connectors: manifest.connectors.map((connector) => ({
        id: connector.id,
        driver: connector.driver,
        vendor: isWorker(connector) ? connector.vendor : null,
        lane: isWorker(connector) ? connector.lane : null,
        capabilities: isWorker(connector) ? connector.capabilities : [],
        quota_pool: isWorker(connector) ? connector.quota_pool : null,
        missing: hub.missingSetup(connector),
      })),
      registry_error: hub.registry.reloadError,
    });
  });

  api.post("/runs", async (c) => {
    const goal = GoalSeedSchema.parse(await c.req.json());
    const id = `run-${randomUUID().slice(0, 8)}`;
    hub.store.createRun(id, goal);
    hub.store.audit({ event: "RUN_CREATED", runId: id });
    await engine.startRun(id, goal);
    return c.json({ id }, 201);
  });
  api.get("/runs/:id", (c) => {
    const run = hub.store.getRun(c.req.param("id"));
    return c.json({
      ...viewRun(run),
      nodes: hub.store.listNodes(run.id).map((n) => ({ ...n, issues: JSON.parse(n.issues) })),
      audit: hub.store.listAudit({ runId: run.id, limit: 200 }).map((a) => ({ ...a, detail: JSON.parse(a.detail) })),
    });
  });
  api.get("/runs/:id/logs", (c) => c.json(hub.store.listLogs(c.req.param("id"), z.coerce.number().int().parse(c.req.query("after") ?? 0))));
  api.post("/runs/:id/answers", async (c) => {
    const run = requireStatus(hub.store.getRun(c.req.param("id")), "AWAITING_ANSWERS");
    const answers = AnswersSchema.parse(await c.req.json());
    const asked: string[] = JSON.parse(run.questions!).map((q: { id: string }) => q.id);
    const unanswered = asked.filter((id) => answers[id] === undefined);
    if (unanswered.length > 0) throw new HubError(400, `Unanswered questions: ${unanswered.join(", ")}`);
    await engine.submitAnswers(run.id, answers);
    return c.json({ ok: true });
  });
  api.post("/runs/:id/lock", async (c) => {
    const run = requireStatus(hub.store.getRun(c.req.param("id")), "AWAITING_LOCK");
    const spec = MicroSpecSchema.parse(await c.req.json());
    const issues = findSpecIssues(spec, hub.registry.current());
    if (issues.length > 0) throw new HubError(400, issues.join("\n"));
    await engine.lockSpec(run.id, spec);
    return c.json({ ok: true });
  });

  api.post("/approvals/:id", async (c) => {
    const decision = DecisionSchema.parse(await c.req.json());
    const approval = hub.store.requirePendingApproval(c.req.param("id"));
    await engine.decide(approval.awakeable_id, decision);
    hub.store.closeApproval(approval.id, decision.approved, decision.note);
    hub.store.audit({ event: decision.approved ? "APPROVED" : "REJECTED", runId: approval.run_id, detail: { title: approval.title, note: decision.note } });
    return c.json({ ok: true });
  });

  api.get("/audit", (c) => c.json(hub.store.listAudit({ runId: null, limit: 300 }).map((a) => ({ ...a, detail: JSON.parse(a.detail) }))));
  api.get("/artifacts/:ref", (c) => c.json(hub.store.getArtifact(c.req.param("ref"))));

  api.get("/connectors", (c) => c.json({ source: hub.registry.source() }));
  api.put("/connectors", async (c) => {
    hub.registry.save(SourceSchema.parse(await c.req.json()).source);
    hub.store.audit({ event: "CONNECTORS_UPDATED" });
    return c.json({ ok: true });
  });
  api.post("/pools/:id/clear-cooldown", async (c) => {
    await engine.clearCooldown(c.req.param("id"));
    hub.store.audit({ event: "COOLDOWN_CLEARED", pool: c.req.param("id") });
    return c.json({ ok: true });
  });
  api.post("/route/simulate", async (c) => {
    const req = RouteSimulationSchema.parse(await c.req.json());
    const { eligible, skipped } = rankConnectors(
      hub.registry.current(),
      { category: req.category, requiresStrictJson: req.requires_strict_json, excludeVendor: req.exclude_vendor, excludeConnectorIds: [] },
      () => [], // the simulator shows the policy, whatever is installed on this machine
    );
    const cooling = eligible.filter((e) => req.cooldown_pools.includes(e.quota_pool));
    const selected = eligible.find((e) => !req.cooldown_pools.includes(e.quota_pool)) ?? null;
    return c.json({
      selected: selected === null ? null : { id: selected.id, driver: selected.driver, quota_pool: selected.quota_pool, lane: selected.lane },
      suspended: selected === null && eligible.length > 0,
      skipped: [...skipped, ...cooling.map((e) => ({ connectorId: e.id, reason: `pool '${e.quota_pool}' is cooling down` }))],
    });
  });

  api.get("/skills", (c) => c.json(hub.knowledge.skills().map((s) => ({ ...s, source: hub.knowledge.skillSource(s.file) }))));
  api.put("/skills/:file", async (c) => {
    hub.knowledge.saveSkill(c.req.param("file"), SourceSchema.parse(await c.req.json()).source);
    hub.store.audit({ event: "SKILL_PATCHED", detail: { file: c.req.param("file") } });
    return c.json({ ok: true });
  });

  api.get("/vault", (c) => c.json({ names: hub.vault.names() })); // values never leave the vault
  api.put("/vault/:name", async (c) => {
    hub.vault.set(c.req.param("name"), SecretSchema.parse(await c.req.json()).value);
    hub.store.audit({ event: "SECRET_SET", detail: { name: c.req.param("name") } });
    return c.json({ ok: true });
  });
  return api;
}

function viewRun(run: RunRow) {
  const parse = (value: string | null) => (value === null ? null : JSON.parse(value));
  return { ...run, goal: JSON.parse(run.goal), questions: parse(run.questions), answers: parse(run.answers), spec: parse(run.spec) };
}

function requireStatus(run: RunRow, expected: RunStatus): RunRow {
  if (run.status !== expected) throw new HubError(409, `Run ${run.id} is ${run.status}, not ${expected}`);
  return run;
}

// --- replies from consumer agents (driver 5) ---------------------------------------------------------------

function inboundHooks(hub: Hub, engine: Engine): Hono {
  const hooks = new Hono();
  const deliver = async (connectorId: string, text: string, ref: string | null) => {
    if (ref === null) throw new HubError(400, "The reply carries no [HUB-REF:...] tag");
    const task = hub.store.findOpenDispatch(connectorId, { id: ref });
    await engine.deliverReply(task.awakeable_id, text);
    hub.store.closeDispatch(task.id, "SUBMITTED");
    hub.store.audit({ event: "REPLY_RECEIVED", runId: task.run_id, nodeId: task.node_id, connectorId });
  };
  const authenticate = (c: Context, token: string | null): string => {
    const connector = hub.registry.current().connectors.find((candidate) => candidate.id === c.req.param("connectorId"));
    const expected = connector?.driver === "async_channel" && hub.vault.has(connector.inbound_token_ref) ? hub.vault.resolve(connector.inbound_token_ref) : null;
    if (expected === null || token === null || !sameSecret(token, expected)) throw new HubError(401, "Invalid bridge token");
    return connector!.id;
  };

  /** Generic bridge: e-mail or Drive watchers (see bridges/) post { subject?, text }. */
  hooks.post("/inbound/:connectorId", async (c) => {
    const connectorId = authenticate(c, bearerToken(c.req.header("authorization")));
    const { subject, text } = InboundSchema.parse(await c.req.json());
    await deliver(connectorId, text, findHubRef(subject, text));
    return c.json({ ok: true });
  });

  /** Telegram webhook. Unrelated messages are acknowledged, otherwise Telegram keeps resending them. */
  hooks.post("/telegram/:connectorId", async (c) => {
    const connectorId = authenticate(c, c.req.header("x-telegram-bot-api-secret-token") ?? null);
    const message = TelegramUpdateSchema.parse(await c.req.json()).message;
    const ref = findHubRef(message?.text, message?.reply_to_message?.text);
    if (message?.text === undefined || ref === null) return c.json({ ok: true, ignored: true });
    await deliver(connectorId, message.text, ref).catch((error: unknown) => {
      if (!(error instanceof HubError)) throw error;
      hub.store.audit({ event: "REPLY_IGNORED", connectorId, detail: error.message });
    });
    return c.json({ ok: true });
  });
  return hooks;
}

// --- MCP (driver 3) ------------------------------------------------------------------------------------------

function mountMcp(app: Hono, hub: Hub, engine: Engine): void {
  const handler = createMcpHandler((context) => createHubMcpServer(hub, engine, context.authInfo!.clientId));
  const serve = (request: Request, token: string | null): Promise<Response> => {
    const agentId = token === null ? null : identifyAgent(hub, token);
    if (agentId === null) throw new HubError(401, "Unknown agent token");
    return handler.fetch(request, { authInfo: { token: token!, clientId: agentId, scopes: [] } });
  };
  app.all("/mcp", (c) => serve(c.req.raw, bearerToken(c.req.header("authorization"))));
  // Consumer apps whose connector form only accepts a URL put their token in the path.
  app.all("/mcp/t/:token", (c) => serve(c.req.raw, c.req.param("token")));
}
