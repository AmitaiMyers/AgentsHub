import * as restate from "@restatedev/restate-sdk";
import type { Hub } from "./hub.ts";
import { BILLING_PRIORITY, isWorker, requirePool, type Manifest, type WorkerConnector } from "./registry.ts";

export interface RouteRequest {
  category: string;
  requiresStrictJson: boolean;
  excludeVendor: string | null;
  excludeConnectorIds: readonly string[];
}
export interface RouteSkip {
  connectorId: string;
  reason: string;
}
export interface PoolStatus {
  available: boolean;
  resetAt: number | null;
  spentUsd: number;
}

interface PoolState extends restate.TypedState {
  resetAt: number;
  spend: { day: string; usd: number };
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);
const nextUtcMidnight = (now: number) => Date.parse(`${utcDay(now)}T00:00:00Z`) + 24 * 60 * 60_000;

async function spentToday(ctx: restate.ObjectSharedContext<PoolState>, now: number): Promise<number> {
  const spend = await ctx.get("spend");
  return spend === null || spend.day !== utcDay(now) ? 0 : spend.usd;
}

/** One instance per quota pool (for example "claude_pro_shared"). Exclusive handlers rule out races. */
export const quotaPoolObject = restate.object({
  name: "QuotaPool",
  handlers: {
    triggerCooldown: async (ctx: restate.ObjectContext<PoolState>, cooldownMinutes: number): Promise<{ resetAt: number }> => {
      const proposed = (await ctx.date.now()) + cooldownMinutes * 60_000;
      const resetAt = Math.max(proposed, (await ctx.get("resetAt")) ?? 0); // a shorter hint never ends a longer cooldown
      ctx.set("resetAt", resetAt);
      return { resetAt };
    },
    clearCooldown: async (ctx: restate.ObjectContext<PoolState>): Promise<void> => {
      ctx.clear("resetAt");
    },
    /** Books the worst-case price before the call, so parallel nodes cannot overshoot the daily cap. */
    reserveSpendUsd: async (
      ctx: restate.ObjectContext<PoolState>,
      req: { amountUsd: number; dailyCapUsd: number },
    ): Promise<{ granted: boolean; day: string }> => {
      const now = await ctx.date.now();
      const spent = await spentToday(ctx, now);
      const granted = spent + req.amountUsd <= req.dailyCapUsd;
      if (granted) ctx.set("spend", { day: utcDay(now), usd: spent + req.amountUsd });
      else ctx.set("resetAt", nextUtcMidnight(now));
      return { granted, day: utcDay(now) };
    },
    /** Replaces a reservation with the real price. */
    settleSpendUsd: async (
      ctx: restate.ObjectContext<PoolState>,
      req: { day: string; reservedUsd: number; actualUsd: number },
    ): Promise<void> => {
      const spend = await ctx.get("spend");
      if (spend === null || spend.day !== req.day) return; // the day rolled over; the old total is gone
      ctx.set("spend", { day: spend.day, usd: Math.max(0, spend.usd - req.reservedUsd + req.actualUsd) });
    },
    status: restate.handlers.object.shared(async (ctx: restate.ObjectSharedContext<PoolState>): Promise<PoolStatus> => {
      const now = await ctx.date.now();
      const resetAt = await ctx.get("resetAt");
      const cooling = resetAt !== null && now < resetAt;
      return { available: !cooling, resetAt: cooling ? resetAt : null, spentUsd: await spentToday(ctx, now) };
    }),
  },
});

/** Pure ranking: capability, lane, vendor isolation and setup filters, then cheapest billing first. */
export function rankConnectors(
  manifest: Manifest,
  req: RouteRequest,
  missingSetup: (connector: WorkerConnector) => string[],
): { eligible: WorkerConnector[]; skipped: RouteSkip[] } {
  const skipped: RouteSkip[] = [];
  const eligible = manifest.connectors
    .filter(isWorker)
    .filter((c) => c.capabilities.includes(req.category))
    .filter((c) => {
      const reason = skipReason(c, req, missingSetup);
      if (reason !== null) skipped.push({ connectorId: c.id, reason });
      return reason === null;
    });
  const priority = (c: WorkerConnector) => BILLING_PRIORITY[requirePool(manifest, c.quota_pool).billing];
  return { eligible: eligible.sort((a, b) => priority(a) - priority(b)), skipped };
}

function skipReason(c: WorkerConnector, req: RouteRequest, missingSetup: (c: WorkerConnector) => string[]): string | null {
  if (req.requiresStrictJson && c.lane !== "strict") return "Lane B cannot satisfy a strict JSON or repository contract";
  if (c.vendor === req.excludeVendor) return `vendor '${c.vendor}' is excluded (cross-model critic isolation)`;
  if (req.excludeConnectorIds.includes(c.id)) return "already failed for this node";
  const missing = missingSetup(c);
  return missing.length === 0 ? null : missing.join(", ");
}

/**
 * Picks the best connector whose shared quota pool is live. When all pools are cooling down the
 * workflow sleeps durably until the earliest reset. Returns null when no connector qualifies at all.
 */
export async function selectOptimalConnector(
  ctx: restate.Context,
  hub: Hub,
  req: RouteRequest,
  trace: { runId: string; nodeId: string },
): Promise<WorkerConnector | null> {
  for (;;) {
    const { eligible, skipped } = await ctx.run("rank-connectors", () =>
      rankConnectors(hub.registry.current(), req, (c) => hub.missingSetup(c)),
    );
    if (eligible.length === 0) {
      await ctx.run("audit-no-route", () => hub.store.audit({ event: "NO_ROUTE", ...trace, detail: { ...req, skipped } }));
      return null;
    }
    const resets: number[] = [];
    for (const connector of eligible) {
      const pool = await ctx.objectClient(quotaPoolObject, connector.quota_pool).status();
      if (pool.available) return connector;
      resets.push(pool.resetAt!);
    }
    const resetAt = Math.min(...resets);
    await ctx.run("audit-suspended", () =>
      hub.store.audit({ event: "ROUTER_SUSPENDED", ...trace, detail: { category: req.category, resetAt } }),
    );
    const now = await ctx.date.now();
    await ctx.sleep(Math.max(1000, resetAt - now), "wait-for-quota");
  }
}
