import { useState, type FormEvent } from "react";
import { api, useAction, type Approval, type Overview, type Pool, type Run } from "./api.ts";
import { ErrorNote, Panel, RUN_STATES, Status, untilText, usd, words } from "./ui.tsx";

export function Home({ overview, reload }: { overview: Overview; reload: () => void }) {
  const waiting = overview.runs.filter((r) => RUN_STATES[r.status].tone === "wait");
  const count = overview.approvals.length + waiting.length;
  return (
    <div className="columns">
      <div>
        <h1>{count === 0 ? "Nothing needs you right now" : count === 1 ? "One thing needs you" : `${count} things need you`}</h1>
        {count > 0 && (
          <div className="inbox">
            {overview.approvals.map((a) => <ApprovalCard key={a.id} approval={a} onDone={reload} />)}
            {waiting.map((r) => (
              <article className="ask" key={r.id}>
                <h3>{RUN_STATES[r.status].label}</h3>
                <p>{r.goal.goal}</p>
                <a className="button primary" href={`#/runs/${r.id}`}>{r.status === "AWAITING_ANSWERS" ? "Answer questions" : "Review plan"}</a>
              </article>
            ))}
          </div>
        )}
        <Panel title="Runs"><RunList runs={overview.runs} /></Panel>
      </div>
      <aside>
        <NewGoal />
        <Panel title="Quota pools">
          <ul className="pools">{overview.pools.map((p) => <PoolRow key={p.id} pool={p} onDone={reload} />)}</ul>
        </Panel>
      </aside>
    </div>
  );
}

export function ApprovalCard({ approval, onDone }: { approval: Approval; onDone: () => void }) {
  const [note, setNote] = useState("");
  const { busy, error, run } = useAction();
  const decide = (approved: boolean) => run(() => api("POST", `/approvals/${approval.id}`, { approved, note }).then(onDone));
  const labels = { TOOL: ["Allow", "Reject"], ESCALATION: ["Retry step", "Stop run"], BUDGET: ["Add budget", "Stop run"] }[approval.kind];
  return (
    <article className="ask">
      <h3>{approval.title}</h3>
      {approval.run_id !== null && <p><a href={`#/runs/${approval.run_id}`}>Open {approval.run_id}</a></p>}
      <ApprovalDetail approval={approval} />
      {approval.kind !== "BUDGET" && (
        <label>
          {approval.kind === "ESCALATION" ? "Guidance for the next attempt" : "Note"}
          <input value={note} onChange={(e) => setNote(e.target.value)} />
        </label>
      )}
      <div className="buttons">
        <button className="primary" disabled={busy} onClick={() => decide(true)}>{labels[0]}</button>
        <button disabled={busy} onClick={() => decide(false)}>{labels[1]}</button>
      </div>
      <ErrorNote error={error} />
    </article>
  );
}

function ApprovalDetail({ approval }: { approval: Approval }) {
  if (approval.kind === "ESCALATION") return <ul>{(approval.detail["issues"] as string[]).map((issue) => <li key={issue}>{issue}</li>)}</ul>;
  return <pre>{JSON.stringify(approval.detail, null, 2)}</pre>;
}

function RunList({ runs }: { runs: Run[] }) {
  if (runs.length === 0) return <p className="empty">No runs yet. Describe a goal to start the first one.</p>;
  return (
    <ul className="runs">
      {runs.map((r) => (
        <li key={r.id}>
          <a href={`#/runs/${r.id}`}>{r.spec?.title ?? r.goal.goal}</a>
          <span className="muted">{usd(r.spent_usd)} of {usd(r.goal.budget_usd)}</span>
          <Status tone={RUN_STATES[r.status].tone}>{RUN_STATES[r.status].label}</Status>
        </li>
      ))}
    </ul>
  );
}

function NewGoal() {
  const { busy, error, run } = useAction();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const repo = String(form.get("repo_path")).trim();
    run(async () => {
      const { id } = await api<{ id: string }>("POST", "/runs", {
        goal: form.get("goal"), constraints: form.get("constraints"), budget_usd: Number(form.get("budget_usd")),
        risk: form.get("risk"), repo_path: repo === "" ? null : repo,
      });
      location.hash = `#/runs/${id}`;
    });
  };
  return (
    <Panel title="New goal">
      <form onSubmit={submit}>
        <label>What should be done?<textarea name="goal" rows={4} required minLength={10} /></label>
        <label>Limits to respect <span className="muted">(optional)</span><textarea name="constraints" rows={2} /></label>
        <label>Repository folder <span className="muted">(optional)</span><input name="repo_path" pattern="/.*" title="An absolute path that starts with /" placeholder="/home/me/project" /></label>
        <div className="pair">
          <label>API budget in USD<input name="budget_usd" type="number" min="0.5" step="0.5" defaultValue="5" required /></label>
          <label>Risk<select name="risk" defaultValue="low"><option>low</option><option>medium</option><option>high</option></select></label>
        </div>
        <button className="primary" disabled={busy}>Start run</button>
        <ErrorNote error={error} />
      </form>
    </Panel>
  );
}

function PoolRow({ pool, onDone }: { pool: Pool; onDone: () => void }) {
  const { busy, error, run } = useAction();
  const cap = pool.daily_usd_cap;
  return (
    <li>
      <div className="pool-line"><strong>{words(pool.id)}</strong>{pool.available ? <Status tone="good">Ready</Status> : <Status tone="wait">Back in {untilText(pool.resetAt!)}</Status>}</div>
      {cap !== undefined && (
        <div className={`meter ${pool.spentUsd >= cap * 0.8 ? "near" : ""}`} role="meter" aria-label={`Spent today, ${words(pool.id)}`} aria-valuemin={0} aria-valuemax={cap} aria-valuenow={pool.spentUsd}>
          <span style={{ width: `${Math.min(100, (pool.spentUsd / cap) * 100)}%` }} />
        </div>
      )}
      <div className="pool-line muted">
        <span>{cap === undefined ? words(pool.billing) : `${usd(pool.spentUsd)} of ${usd(cap)} spent today`}</span>
        <span>{pool.calls_last_5h} calls in 5 h</span>
      </div>
      {!pool.available && <button disabled={busy} onClick={() => run(() => api("POST", `/pools/${pool.id}/clear-cooldown`).then(onDone))}>Use now</button>}
      <ErrorNote error={error} />
    </li>
  );
}
