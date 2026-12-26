import { useCallback, useEffect, useRef, useState } from "react";
import type { Answers, Artifact, GoalSeed, Interview, MicroSpec } from "../../src/core/contracts.ts";
import type { ApprovalRow, AuditRow, LogRow, NodeRow, RunRow } from "../../src/core/store.ts";

export type Run = Omit<RunRow, "goal" | "questions" | "answers" | "spec"> & {
  goal: GoalSeed;
  questions: Interview["questions"] | null;
  answers: Answers | null;
  spec: MicroSpec | null;
};
export type RunNode = Omit<NodeRow, "issues"> & { issues: string[] };
export type AuditEntry = Omit<AuditRow, "detail"> & { detail: unknown };
export type RunDetail = Run & { nodes: RunNode[]; audit: AuditEntry[] };
export type Approval = Omit<ApprovalRow, "detail"> & { detail: Record<string, unknown> };
export type { Artifact, LogRow, MicroSpec };

export interface Pool {
  id: string;
  billing: "flat_subscription" | "consumer_free" | "consumer_beta" | "local_free" | "pay_per_token";
  daily_usd_cap?: number;
  available: boolean;
  resetAt: number | null;
  spentUsd: number;
  calls_last_5h: number;
}
export interface Connector {
  id: string;
  driver: string;
  vendor: string | null;
  lane: "strict" | "normalized" | null;
  capabilities: string[];
  quota_pool: string | null;
  missing: string[];
}
export interface Overview {
  runs: Run[];
  approvals: Approval[];
  pools: Pool[];
  connectors: Connector[];
  registry_error: string | null;
}

const TOKEN_KEY = "hub-founder-token";
export const session = {
  token: () => sessionStorage.getItem(TOKEN_KEY),
  signIn: (token: string) => sessionStorage.setItem(TOKEN_KEY, token),
  signOut: () => {
    sessionStorage.removeItem(TOKEN_KEY);
    location.reload();
  },
};

export async function api<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: { authorization: `Bearer ${session.token()}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error);
  return payload as T;
}

const messageOf = (error: unknown) => (error instanceof TypeError ? "The hub is not reachable. Check that it is running." : (error as Error).message);

/** Loads a path and, with an interval, keeps it fresh. The last good data stays visible when a refresh fails. */
export function useResource<T>(path: string, intervalMs: number | null = null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(
    () => api<T>("GET", path).then((next) => { setData(next); setError(null); }, (e: unknown) => setError(messageOf(e))),
    [path],
  );
  useEffect(() => {
    void reload();
    if (intervalMs === null) return;
    const timer = setInterval(reload, intervalMs);
    return () => clearInterval(timer);
  }, [reload, intervalMs]);
  return { data, error, reload };
}

/** Runs one user action at a time and exposes its error. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void action().catch((e: unknown) => setError(messageOf(e))).finally(() => setBusy(false));
  };
  return { busy, error, run };
}

/** Appends only the log lines that arrived since the last poll. */
export function useLogs(runId: string, live: boolean): LogRow[] {
  const [lines, setLines] = useState<LogRow[]>([]);
  const last = useRef(0);
  const loading = useRef(false);
  useEffect(() => {
    const load = async () => {
      if (loading.current) return;
      loading.current = true;
      const next = await api<LogRow[]>("GET", `/runs/${runId}/logs?after=${last.current}`).catch(() => []); // the run poll already reports outages
      loading.current = false;
      if (next.length === 0) return;
      last.current = next.at(-1)!.seq;
      setLines((lines) => [...lines, ...next].slice(-2000));
    };
    void load();
    if (!live) return;
    const timer = setInterval(load, 1500);
    return () => clearInterval(timer);
  }, [runId, live]);
  return lines;
}
