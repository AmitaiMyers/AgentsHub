import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { HubError } from "./errors.ts";

export type RunStatus =
  | "INTERVIEWING"
  | "AWAITING_ANSWERS"
  | "DRAFTING_SPEC"
  | "AWAITING_LOCK"
  | "EXECUTING"
  | "COMMITTING"
  | "COMPLETED"
  | "FAILED";
export type NodeStatus = "PENDING" | "RUNNING" | "COMPLETED" | "ESCALATED";
export type ApprovalKind = "TOOL" | "ESCALATION" | "BUDGET";

export interface RunRow {
  id: string;
  goal: string;
  status: RunStatus;
  questions: string | null;
  answers: string | null;
  spec: string | null;
  spent_usd: number;
  detail: string | null;
  created_at: number;
}
export interface NodeRow {
  run_id: string;
  node_id: string;
  status: NodeStatus;
  producer: string | null;
  critic: string | null;
  artifact_ref: string | null;
  issues: string;
}
export interface DispatchRow {
  id: string;
  awakeable_id: string;
  connector_id: string;
  run_id: string;
  node_id: string;
  context_ref: string;
  title: string;
  status: "QUEUED" | "CLAIMED" | "SUBMITTED" | "EXPIRED";
  created_at: number;
}
export interface ApprovalRow {
  id: string;
  awakeable_id: string;
  kind: ApprovalKind;
  run_id: string | null;
  title: string;
  detail: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  note: string | null;
  created_at: number;
}
export interface AuditEvent {
  event: string;
  runId?: string | null;
  nodeId?: string | null;
  connectorId?: string | null;
  pool?: string | null;
  costUsd?: number;
  detail?: unknown;
}
export interface AuditRow {
  seq: number;
  at: number;
  event: string;
  run_id: string | null;
  node_id: string | null;
  connector_id: string | null;
  pool: string | null;
  cost_usd: number;
  detail: string;
}
export interface LogRow {
  seq: number;
  at: number;
  run_id: string;
  node_id: string;
  connector_id: string;
  line: string;
}

const appendOnly = (table: string) => `
  CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
    BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
    BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`;

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS artifacts (
    ref TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL, run_id TEXT, node_id TEXT,
    connector_id TEXT, pool TEXT, cost_usd REAL NOT NULL, detail TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS verdicts (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, artifact_ref TEXT NOT NULL REFERENCES artifacts(ref),
    producer TEXT NOT NULL, critic TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY, goal TEXT NOT NULL, status TEXT NOT NULL, questions TEXT, answers TEXT, spec TEXT,
    spent_usd REAL NOT NULL DEFAULT 0, detail TEXT, created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS nodes (
    run_id TEXT NOT NULL, node_id TEXT NOT NULL, status TEXT NOT NULL, producer TEXT, critic TEXT, artifact_ref TEXT,
    issues TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (run_id, node_id)) STRICT;
  CREATE TABLE IF NOT EXISTS dispatches (
    id TEXT PRIMARY KEY, awakeable_id TEXT NOT NULL UNIQUE, connector_id TEXT NOT NULL, run_id TEXT NOT NULL,
    node_id TEXT NOT NULL, context_ref TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
    created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY, awakeable_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, run_id TEXT, title TEXT NOT NULL,
    detail TEXT NOT NULL, status TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS logs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, run_id TEXT NOT NULL, node_id TEXT NOT NULL,
    connector_id TEXT NOT NULL, line TEXT NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS audit_run ON audit(run_id, seq);
  CREATE INDEX IF NOT EXISTS logs_run ON logs(run_id, seq);
  ${["artifacts", "audit", "verdicts"].map(appendOnly).join("")}`;

/** SQLite (WAL) store: immutable claim-check artifacts, append-only ledger, and mutable run projections. */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // --- claim-check artifacts -------------------------------------------------------------------

  /** Content-addressed, so storing the same body twice (a replayed step) returns the same reference. */
  putArtifact(kind: string, body: unknown): string {
    const json = JSON.stringify(body);
    const ref = `ctx_${createHash("sha256").update(`${kind}\0${json}`).digest("hex").slice(0, 32)}`;
    this.run("INSERT OR IGNORE INTO artifacts VALUES (?, ?, ?, ?)", ref, kind, json, Date.now());
    return ref;
  }

  getArtifact(ref: string): { ref: string; kind: string; body: unknown } {
    const row = this.one<{ kind: string; body: string }>("SELECT kind, body FROM artifacts WHERE ref = ?", ref);
    if (row === null) throw new HubError(404, `Unknown context_ref_id '${ref}'`);
    return { ref, kind: row.kind, body: JSON.parse(row.body) };
  }

  addPassingVerdict(artifactRef: string, producer: string, critic: string): void {
    this.run(
      "INSERT INTO verdicts (artifact_ref, producer, critic, created_at) VALUES (?, ?, ?, ?)",
      artifactRef, producer, critic, Date.now(),
    );
  }

  hasPassingVerdict(artifactRef: string): boolean {
    return this.one("SELECT seq FROM verdicts WHERE artifact_ref = ? LIMIT 1", artifactRef) !== null;
  }

  // --- audit ledger and live logs --------------------------------------------------------------

  audit(e: AuditEvent): void {
    this.run(
      "INSERT INTO audit (at, event, run_id, node_id, connector_id, pool, cost_usd, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      Date.now(), e.event, e.runId ?? null, e.nodeId ?? null, e.connectorId ?? null, e.pool ?? null, e.costUsd ?? 0,
      JSON.stringify(e.detail ?? null),
    );
  }

  listAudit(filter: { runId: string | null; limit: number }): AuditRow[] {
    return this.all<AuditRow>(
      "SELECT * FROM audit WHERE (?1 IS NULL OR run_id = ?1) ORDER BY seq DESC LIMIT ?2", filter.runId, filter.limit,
    );
  }

  /** Dispatches per quota pool since a point in time, for the dashboard gauges. */
  countCallsByPool(since: number): { pool: string; calls: number }[] {
    return this.all("SELECT pool, COUNT(*) AS calls FROM audit WHERE event = 'DISPATCH' AND at >= ? GROUP BY pool", since);
  }

  appendLog(log: { runId: string; nodeId: string; connectorId: string; line: string }): void {
    this.run(
      "INSERT INTO logs (at, run_id, node_id, connector_id, line) VALUES (?, ?, ?, ?, ?)",
      Date.now(), log.runId, log.nodeId, log.connectorId, log.line,
    );
  }

  listLogs(runId: string, after: number): LogRow[] {
    return this.all<LogRow>("SELECT * FROM logs WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT 500", runId, after);
  }

  // --- runs and nodes --------------------------------------------------------------------------

  createRun(id: string, goal: unknown): void {
    this.run(
      "INSERT INTO runs (id, goal, status, created_at) VALUES (?, ?, 'INTERVIEWING', ?)", id, JSON.stringify(goal), Date.now(),
    );
  }

  updateRun(id: string, patch: Partial<Omit<RunRow, "id" | "goal" | "created_at">>): void {
    const columns = Object.keys(patch);
    const values = Object.values(patch) as SQLInputValue[];
    this.run(`UPDATE runs SET ${columns.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, ...values, id);
  }

  getRun(id: string): RunRow {
    const row = this.one<RunRow>("SELECT * FROM runs WHERE id = ?", id);
    if (row === null) throw new HubError(404, `Unknown run '${id}'`);
    return row;
  }

  listRuns(): RunRow[] {
    return this.all<RunRow>("SELECT * FROM runs ORDER BY created_at DESC LIMIT 100");
  }

  saveNode(row: Omit<NodeRow, "issues"> & { issues: string[] }): void {
    this.run(
      "INSERT OR REPLACE INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?)",
      row.run_id, row.node_id, row.status, row.producer, row.critic, row.artifact_ref, JSON.stringify(row.issues),
    );
  }

  listNodes(runId: string): NodeRow[] {
    return this.all<NodeRow>("SELECT * FROM nodes WHERE run_id = ?", runId);
  }

  // --- work handed to agents that answer later (MCP pull, e-mail, Telegram) --------------------

  createDispatch(d: Omit<DispatchRow, "status" | "created_at">): void {
    this.run(
      "INSERT OR IGNORE INTO dispatches VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?)",
      d.id, d.awakeable_id, d.connector_id, d.run_id, d.node_id, d.context_ref, d.title, Date.now(),
    );
  }

  /** Oldest open task. An agent that crashed after claiming gets the same task again. */
  claimNextTask(connectorId: string): DispatchRow | null {
    const next = this.one<DispatchRow>(
      `SELECT * FROM dispatches WHERE connector_id = ? AND status IN ('CLAIMED', 'QUEUED')
       ORDER BY status = 'QUEUED', created_at, id LIMIT 1`,
      connectorId,
    );
    if (next !== null) this.run("UPDATE dispatches SET status = 'CLAIMED' WHERE id = ?", next.id);
    return next;
  }

  ownsContext(connectorId: string, contextRef: string): boolean {
    return this.one("SELECT id FROM dispatches WHERE connector_id = ? AND context_ref = ? LIMIT 1", connectorId, contextRef) !== null;
  }

  findOpenDispatch(connectorId: string, by: { awakeableId: string } | { id: string }): DispatchRow {
    const [column, value] = "id" in by ? (["id", by.id] as const) : (["awakeable_id", by.awakeableId] as const);
    const row = this.one<DispatchRow>(
      `SELECT * FROM dispatches WHERE connector_id = ? AND ${column} = ? AND status IN ('QUEUED', 'CLAIMED')`, connectorId, value,
    );
    if (row === null) throw new HubError(404, `No open task '${value}' for '${connectorId}'`);
    return row;
  }

  closeDispatch(id: string, status: "SUBMITTED" | "EXPIRED"): void {
    this.run("UPDATE dispatches SET status = ? WHERE id = ?", status, id);
  }

  // --- founder approvals -----------------------------------------------------------------------

  createApproval(a: Pick<ApprovalRow, "awakeable_id" | "kind" | "run_id" | "title"> & { detail: unknown }): void {
    this.run(
      "INSERT OR IGNORE INTO approvals VALUES (?, ?, ?, ?, ?, ?, 'PENDING', NULL, ?)",
      randomUUID(), a.awakeable_id, a.kind, a.run_id, a.title, JSON.stringify(a.detail), Date.now(),
    );
  }

  listPendingApprovals(): ApprovalRow[] {
    return this.all<ApprovalRow>("SELECT * FROM approvals WHERE status = 'PENDING' ORDER BY created_at");
  }

  requirePendingApproval(id: string): ApprovalRow {
    const row = this.one<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", id);
    if (row === null) throw new HubError(404, `Unknown approval '${id}'`);
    if (row.status !== "PENDING") throw new HubError(409, `Approval '${id}' is already ${row.status}`);
    return row;
  }

  closeApproval(id: string, approved: boolean, note: string): void {
    this.run("UPDATE approvals SET status = ?, note = ? WHERE id = ?", approved ? "APPROVED" : "REJECTED", note, id);
  }

  // --- helpers ---------------------------------------------------------------------------------

  private run(sql: string, ...params: SQLInputValue[]): void {
    this.db.prepare(sql).run(...params);
  }

  private one<T>(sql: string, ...params: SQLInputValue[]): T | null {
    return (this.db.prepare(sql).get(...params) as T | undefined) ?? null;
  }

  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }
}
