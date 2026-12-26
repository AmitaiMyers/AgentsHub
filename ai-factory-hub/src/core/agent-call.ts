import type * as restate from "@restatedev/restate-sdk";
import type { z } from "zod";
import { runApiModel, worstCaseCostUsd } from "../drivers/api-model.ts";
import { runCliAgent } from "../drivers/cli.ts";
import { failed, type DriverOutcome } from "../drivers/outcome.ts";
import { passGuardrail } from "./approvals.ts";
import { parseReply, toJsonSchema } from "./contracts.ts";
import { ASK_FIRST_API_USD } from "./guardrail.ts";
import type { Hub } from "./hub.ts";
import { framed } from "./prompts.ts";
import { requirePool, type ApiConnector, type CliConnector, type WorkerConnector } from "./registry.ts";
import { quotaPoolObject, selectOptimalConnector } from "./router.ts";
import { Workspace } from "./workspace.ts";

export interface Trace {
  runId: string;
  nodeId: string;
}
export interface SyncCall {
  prompt: string;
  schema: Record<string, unknown>;
  workspaceId: string;
  /** Restores the workspace inside the same durable step, so a replay after a crash starts clean. */
  prepare: (workspace: Workspace) => Promise<void>;
}

export type SyncConnector = CliConnector | ApiConnector;

export function isSync(connector: WorkerConnector): connector is SyncConnector {
  return connector.driver === "cli_subprocess" || connector.driver === "api_model";
}

/** Runs one CLI or API call with guardrail, budget reservation, cooldown handling and audit. */
export async function callSyncDriver(
  ctx: restate.Context,
  hub: Hub,
  connector: SyncConnector,
  call: SyncCall,
  trace: Trace,
): Promise<DriverOutcome> {
  const estimateUsd = connector.driver === "api_model" ? worstCaseCostUsd(connector, call) : 0;
  const expensive = estimateUsd > ASK_FIRST_API_USD;
  const refusal = await passGuardrail(ctx, hub, {
    tool: expensive ? "driver.api_model.expensive" : `driver.${connector.driver}`,
    args: { connector: connector.id, prompt: call.prompt, worst_case_usd: estimateUsd },
    runId: trace.runId,
    title: `Call ${connector.id} (up to $${estimateUsd.toFixed(2)})`,
  });
  if (refusal !== null) return failed(refusal);

  const poolConfig = await ctx.run("read-pool", () => requirePool(hub.registry.current(), connector.quota_pool));
  const pool = ctx.objectClient(quotaPoolObject, connector.quota_pool);
  let reservationDay: string | null = null;
  if (poolConfig.billing === "pay_per_token") {
    const dailyCapUsd = poolConfig.daily_usd_cap;
    if (estimateUsd > dailyCapUsd) return failed(`One call can cost $${estimateUsd.toFixed(2)}, more than the daily cap of $${dailyCapUsd}`);
    const reservation = await pool.reserveSpendUsd({ amountUsd: estimateUsd, dailyCapUsd });
    if (!reservation.granted) {
      await ctx.run("audit-cap", () => hub.store.audit({ event: "DAILY_CAP_HIT", ...trace, connectorId: connector.id, pool: connector.quota_pool }));
      return { status: "RATE_LIMITED", cooldownMinutes: 0, detail: "Daily USD cap reached" }; // the pool already set its own reset
    }
    reservationDay = reservation.day;
  }

  const outcome = await ctx.run(`exec-${connector.id}`, async () => {
    hub.store.audit({ event: "DISPATCH", ...trace, connectorId: connector.id, pool: connector.quota_pool });
    const result = await execute(hub, connector, call, trace);
    hub.store.audit({
      event: `DRIVER_${result.status}`,
      ...trace,
      connectorId: connector.id,
      pool: connector.quota_pool,
      costUsd: costOf(result),
      detail: result.status === "OK" ? null : hub.vault.redact(result.detail),
    });
    return result;
  }, { maxRetryAttempts: 3 });

  if (reservationDay !== null) {
    await pool.settleSpendUsd({ day: reservationDay, reservedUsd: estimateUsd, actualUsd: costOf(outcome) });
  }
  if (outcome.status === "RATE_LIMITED") await pool.triggerCooldown(outcome.cooldownMinutes ?? poolConfig.cooldown_minutes);
  return outcome;
}

export function costOf(outcome: DriverOutcome): number {
  return outcome.status === "RATE_LIMITED" ? 0 : outcome.costUsd;
}

async function execute(hub: Hub, connector: SyncConnector, call: SyncCall, trace: Trace): Promise<DriverOutcome> {
  const workspace = new Workspace(hub.config.root, call.workspaceId);
  await call.prepare(workspace);
  const log = (line: string) => hub.store.appendLog({ ...trace, connectorId: connector.id, line: hub.vault.redact(line) });
  if (connector.driver === "cli_subprocess")
    return runCliAgent(connector, {
      prompt: call.prompt,
      cwd: workspace.dir,
      hubRoot: hub.config.root,
      hubMcpUrl: `http://127.0.0.1:${hub.config.port}/mcp`,
      hubMcpToken: hub.sessionTokenFor(connector.id),
      onLine: log,
    });
  log(`POST ${connector.protocol} model=${connector.model}`);
  const secret = connector.secret_ref === undefined ? null : hub.vault.resolve(connector.secret_ref);
  return runApiModel(connector, { prompt: call.prompt, schema: call.schema, secret });
}

export type TurnResult<T> =
  | { ok: true; value: T; connectorId: string; costUsd: number }
  | { ok: false; error: string; costUsd: number };

const MAX_CONTRACT_RETRIES = 2;

/**
 * One structured question to the best available strict model (planner, critic, normalizer).
 * Fails over on rate limits and outages, and repeats when the reply breaks the output contract.
 */
export async function runAgentTurn<T>(
  ctx: restate.Context,
  hub: Hub,
  turn: { category: string; excludeVendor: string | null; schema: z.ZodType<T>; body: string },
  trace: Trace,
): Promise<TurnResult<T>> {
  const schema = toJsonSchema(turn.schema);
  const basePrompt = await ctx.run(`compose-${turn.category}`, () =>
    framed(hub.knowledge.constitution(), hub.knowledge.skillFor(turn.category), turn.body, schema),
  );
  const broken: string[] = [];
  let contractErrors: string[] = [];
  let costUsd = 0;
  while (contractErrors.length <= MAX_CONTRACT_RETRIES) {
    const connector = await selectOptimalConnector(
      ctx, hub,
      { category: turn.category, requiresStrictJson: true, excludeVendor: turn.excludeVendor, excludeConnectorIds: broken },
      trace,
    );
    if (connector === null || !isSync(connector)) return { ok: false, error: `No connector is available for '${turn.category}'`, costUsd };
    const correction = contractErrors.length === 0 ? "" : `\n\nYour previous reply was rejected: ${contractErrors.at(-1)}`;
    const outcome = await callSyncDriver(
      ctx, hub, connector,
      {
        prompt: basePrompt + correction,
        schema,
        workspaceId: `${trace.runId}--${trace.nodeId}--${turn.category}`,
        prepare: (workspace) => workspace.prepare(null, []),
      },
      trace,
    );
    costUsd += costOf(outcome);
    if (outcome.status === "RATE_LIMITED") continue;
    if (outcome.status === "FAILED") {
      broken.push(connector.id);
      continue;
    }
    const reply = parseReply(turn.schema, outcome.text);
    if (reply.ok) return { ok: true, value: reply.value, connectorId: connector.id, costUsd };
    contractErrors = [...contractErrors, reply.error];
  }
  return { ok: false, error: `'${turn.category}' kept breaking its output contract: ${contractErrors.at(-1)}`, costUsd };
}
