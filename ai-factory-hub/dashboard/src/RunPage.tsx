import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, useAction, useLogs, useResource, type Approval, type Artifact, type LogRow, type MicroSpec, type RunDetail, type RunNode } from "./api.ts";
import { ApprovalCard } from "./Home.tsx";
import { AuditTable, clock, ErrorNote, Panel, RUN_STATES, Status, usd, words, type Tone } from "./ui.tsx";

export function RunPage({ id, approvals }: { id: string; approvals: Approval[] }) {
  const { data: run, error, reload } = useResource<RunDetail>(`/runs/${id}`, 1500);
  const logs = useLogs(id, run === null || !["COMPLETED", "FAILED"].includes(run.status));
  if (run === null) return <><ErrorNote error={error} />{error === null && <p className="empty">Loading run</p>}</>;
  const state = RUN_STATES[run.status];
  return (
    <>
      <h1>{run.spec?.title ?? "New run"}</h1>
      <p className="lede">{run.goal.goal}</p>
      <div className="facts">
        <Status tone={state.tone}>{state.label}</Status>
        <span>{usd(run.spent_usd)} of {usd(run.goal.budget_usd)} API budget</span>
        <span>{run.goal.repo_path ?? "No repository"}</span>
      </div>
      <ErrorNote error={error} />
      {run.detail !== null && <p className={run.status === "FAILED" ? "error" : "delivered"}>{run.status === "COMPLETED" ? `Delivered to ${run.detail}` : run.detail}</p>}
      <div className="inbox">{approvals.map((a) => <ApprovalCard key={a.id} approval={a} onDone={reload} />)}</div>
      {run.status === "AWAITING_ANSWERS" && <Interview run={run} onDone={reload} />}
      {run.status === "AWAITING_LOCK" && <LockSpec run={run} onDone={reload} />}
      {run.nodes.length > 0 && <Line spec={run.spec!} nodes={run.nodes} />}
      <Panel title="Live output"><LogView lines={logs} /></Panel>
      <Panel title="Audit trail"><AuditTable entries={run.audit} showRun={false} /></Panel>
    </>
  );
}

function Interview({ run, onDone }: { run: RunDetail; onDone: () => void }) {
  const action = useAction();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const answers = Object.fromEntries(new FormData(event.currentTarget));
    action.run(() => api("POST", `/runs/${run.id}/answers`, answers).then(onDone));
  };
  return (
    <Panel title="Questions before planning">
      <form onSubmit={submit} className="narrow">
        {run.questions!.map((q) => (
          <label key={q.id}>{q.question}<span className="muted">{q.why}</span><textarea name={q.id} rows={2} required /></label>
        ))}
        <button className="primary" disabled={action.busy}>Send answers</button>
        <ErrorNote error={action.error} />
      </form>
    </Panel>
  );
}

function LockSpec({ run, onDone }: { run: RunDetail; onDone: () => void }) {
  const [source, setSource] = useState<string | null>(null);
  const action = useAction();
  const lock = () => action.run(async () => {
    await api("POST", `/runs/${run.id}/lock`, source === null ? run.spec : JSON.parse(source));
    onDone();
  });
  return (
    <Panel title="Plan" aside={source === null && <button onClick={() => setSource(JSON.stringify(run.spec, null, 2))}>Edit as JSON</button>}>
      {source === null ? <SpecView spec={run.spec!} /> : <textarea className="code" rows={26} value={source} onChange={(e) => setSource(e.target.value)} aria-label="Plan as JSON" spellCheck={false} />}
      <div className="buttons">
        <button className="primary" disabled={action.busy} onClick={lock}>Approve plan and build</button>
        {source !== null && <button onClick={() => setSource(null)}>Discard edits</button>}
      </div>
      <ErrorNote error={action.error} />
    </Panel>
  );
}

function SpecView({ spec }: { spec: MicroSpec }) {
  return (
    <ol className="steps">
      {spec.nodes.map((n) => (
        <li key={n.id}>
          <h3>{n.title}</h3>
          <p className="muted">{words(n.category)}{n.depends_on.length > 0 && `, after ${n.depends_on.join(" and ")}`}</p>
          <p className="prewrap">{n.instructions}</p>
          <p>Accepted when:</p>
          <ul>
            {n.rubric.map((r) => <li key={r.id}>{r.criterion}</li>)}
            {n.checks.map((c) => <li key={c.name}><code>{c.command.join(" ")}</code> succeeds</li>)}
          </ul>
        </li>
      ))}
    </ol>
  );
}

// --- the production line: every step with its maker and its independent checker -------------------------

const CARD = { width: 250, height: 138, gapX: 64, gapY: 22 };
const NODE_STATES: Record<RunNode["status"], { tone: Tone; label: string }> = {
  PENDING: { tone: "idle", label: "Waiting" },
  RUNNING: { tone: "work", label: "In progress" },
  COMPLETED: { tone: "good", label: "Verified" },
  ESCALATED: { tone: "wait", label: "Needs you" },
};

function layout(spec: MicroSpec): Map<string, { x: number; y: number }> {
  const column = new Map<string, number>();
  const columnOf = (id: string): number => {
    const known = column.get(id);
    if (known !== undefined) return known;
    const depth = Math.max(-1, ...spec.nodes.find((n) => n.id === id)!.depends_on.map(columnOf)) + 1;
    column.set(id, depth);
    return depth;
  };
  const rows: number[] = [];
  return new Map(spec.nodes.map((n) => {
    const x = columnOf(n.id);
    const y = rows[x] ?? 0;
    rows[x] = y + 1;
    return [n.id, { x: x * (CARD.width + CARD.gapX), y: y * (CARD.height + CARD.gapY) }];
  }));
}

function Line({ spec, nodes }: { spec: MicroSpec; nodes: RunNode[] }) {
  const [openRef, setOpenRef] = useState<string | null>(null);
  const positions = layout(spec);
  const at = (id: string) => positions.get(id)!;
  const width = Math.max(...[...positions.values()].map((p) => p.x)) + CARD.width;
  const height = Math.max(...[...positions.values()].map((p) => p.y)) + CARD.height;
  const nodeOf = (id: string) => nodes.find((n) => n.node_id === id)!;
  return (
    <Panel title="Production line">
      <div className="scroll">
        <div className="line" style={{ width, height }}>
          <svg width={width} height={height} aria-hidden="true">
            {spec.nodes.flatMap((n) => n.depends_on.map((dep) => {
              const from = { x: at(dep).x + CARD.width, y: at(dep).y + CARD.height / 2 };
              const to = { x: at(n.id).x, y: at(n.id).y + CARD.height / 2 };
              const bend = (from.x + to.x) / 2;
              return <path key={`${dep}-${n.id}`} className={nodeOf(dep).status === "COMPLETED" ? "done" : ""} d={`M${from.x} ${from.y}C${bend} ${from.y} ${bend} ${to.y} ${to.x} ${to.y}`} />;
            }))}
          </svg>
          {spec.nodes.map((n) => {
            const node = nodeOf(n.id);
            const { tone, label } = NODE_STATES[node.status];
            return (
              <article key={n.id} className={`station ${tone}`} style={{ left: at(n.id).x, top: at(n.id).y, width: CARD.width, height: CARD.height }}>
                <h3 title={n.title}>{n.title}</h3>
                <Status tone={tone}>{label}</Status>
                {node.producer === null ? <p className="muted">{words(n.category)}</p> : <p className="muted">Made by {words(node.producer)}<br />Checked by {words(node.critic!)}</p>}
                {node.artifact_ref !== null && <button className="link" onClick={() => setOpenRef(node.artifact_ref)}>View result</button>}
              </article>
            );
          })}
        </div>
      </div>
      {openRef !== null && <ArtifactView key={openRef} reference={openRef} onClose={() => setOpenRef(null)} />}
    </Panel>
  );
}

function ArtifactView({ reference, onClose }: { reference: string; onClose: () => void }) {
  const { data, error } = useResource<{ body: Artifact }>(`/artifacts/${reference}`);
  const facts = data === null ? [] : Object.entries(data.body.fields);
  return (
    <div className="artifact">
      <header><h3>Result{data !== null && `: ${data.body.nodeId}`}</h3><button onClick={onClose}>Close</button></header>
      <ErrorNote error={error} />
      {data !== null && <p className="prewrap">{data.body.summary}</p>}
      {facts.length > 0 && <dl>{facts.map(([name, value]) => <div key={name}><dt>{words(name)}</dt><dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd></div>)}</dl>}
      {data !== null && data.body.patch !== "" && <pre className="patch">{data.body.patch.split("\n").map((l, i) => <span key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : ""}>{l}{"\n"}</span>)}</pre>}
    </div>
  );
}

function LogView({ lines }: { lines: LogRow[] }) {
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useEffect(() => {
    if (pinned.current) box.current?.scrollTo(0, box.current.scrollHeight);
  }, [lines]);
  if (lines.length === 0) return <p className="empty">Agent output appears here while a step runs.</p>;
  return (
    <div className="log" ref={box} tabIndex={0} onScroll={(e) => { const b = e.currentTarget; pinned.current = b.scrollHeight - b.scrollTop - b.clientHeight < 40; }}>
      {lines.map((l) => <div key={l.seq}><span className="who">{clock(l.at)} {l.node_id}, {l.connector_id}</span>{l.line}</div>)}
    </div>
  );
}
