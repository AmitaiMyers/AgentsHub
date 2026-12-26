import type { ReactNode } from "react";
import type { AuditEntry, Run } from "./api.ts";

export type Tone = "good" | "wait" | "bad" | "work" | "idle";
const TONE_SIGNS: Record<Tone, string> = { good: "✓", wait: "!", bad: "×", work: "↻", idle: "–" };

/** State is always sign plus words, so it never depends on colour alone. */
export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`status ${tone}`}>
      <span className="sign" aria-hidden="true">{TONE_SIGNS[tone]}</span>
      {children}
    </span>
  );
}

export const RUN_STATES: Record<Run["status"], { tone: Tone; label: string }> = {
  INTERVIEWING: { tone: "work", label: "Preparing questions" },
  AWAITING_ANSWERS: { tone: "wait", label: "Needs your answers" },
  DRAFTING_SPEC: { tone: "work", label: "Drafting the plan" },
  AWAITING_LOCK: { tone: "wait", label: "Plan needs approval" },
  EXECUTING: { tone: "work", label: "Building" },
  COMMITTING: { tone: "work", label: "Delivering" },
  COMPLETED: { tone: "good", label: "Delivered" },
  FAILED: { tone: "bad", label: "Stopped" },
};

export function ErrorNote({ error }: { error: string | null }) {
  return error === null ? null : <p className="error" role="alert">{error}</p>;
}

export function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel">
      <header><h2>{title}</h2>{aside}</header>
      {children}
    </section>
  );
}

export const words = (id: string) => id.replaceAll("_", " ").toLowerCase();
const sentence = (id: string) => words(id).replace(/^./, (c) => c.toUpperCase());
export const usd = (value: number) => `$${value.toFixed(2)}`;
export const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function untilText(at: number): string {
  const minutes = Math.max(1, Math.ceil((at - Date.now()) / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function AuditTable({ entries, showRun }: { entries: AuditEntry[]; showRun: boolean }) {
  if (entries.length === 0) return <p className="empty">Nothing recorded yet.</p>;
  return (
    <div className="scroll">
      <table>
        <thead><tr><th>Time</th><th>Event</th>{showRun && <th>Run</th>}<th>Step</th><th>Agent</th><th className="num">Cost</th><th>Detail</th></tr></thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.seq}>
              <td className="nowrap">{clock(e.at)}</td>
              <td className="nowrap">{sentence(e.event)}</td>
              {showRun && <td className="nowrap">{e.run_id !== null && <a href={`#/runs/${e.run_id}`}>{e.run_id}</a>}</td>}
              <td className="nowrap">{e.node_id}</td>
              <td className="nowrap">{e.connector_id}</td>
              <td className="num">{e.cost_usd > 0 ? `$${e.cost_usd.toFixed(4)}` : ""}</td>
              <td className="detail">{e.detail === null ? "" : typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
