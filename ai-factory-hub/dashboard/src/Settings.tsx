import { useState, type FormEvent } from "react";
import { api, useAction, useResource, type AuditEntry, type Overview } from "./api.ts";
import { AuditTable, ErrorNote, Panel, Status, words } from "./ui.tsx";

export function Connectors({ overview, reload }: { overview: Overview; reload: () => void }) {
  return (
    <>
      <h1>Connectors</h1>
      <p className="lede">Agents and tools the hub can use. One that is not ready is skipped when work is assigned.</p>
      {overview.registry_error !== null && <ErrorNote error={`hub.connectors.yaml has an error, so the last working version stays active. ${overview.registry_error}`} />}
      <Panel title="Status">
        <div className="scroll">
          <table>
            <thead><tr><th>Connector</th><th>State</th><th>Vendor</th><th>Quota pool</th><th>Used for</th></tr></thead>
            <tbody>
              {overview.connectors.map((c) => (
                <tr key={c.id}>
                  <td className="nowrap">{words(c.id)}</td>
                  <td>{c.missing.length === 0 ? <Status tone="good">Ready</Status> : <Status tone="wait">{c.missing.join(", ")}</Status>}</td>
                  <td>{c.vendor ?? "tool source"}</td>
                  <td className="nowrap">{c.quota_pool === null ? "" : words(c.quota_pool)}</td>
                  <td>{c.capabilities.map(words).join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Simulator overview={overview} />
      <SourceEditor title="hub.connectors.yaml" path="/connectors" onSaved={reload} />
    </>
  );
}

interface Simulation {
  selected: { id: string; quota_pool: string } | null;
  suspended: boolean;
  skipped: { connectorId: string; reason: string }[];
}

function Simulator({ overview }: { overview: Overview }) {
  const [result, setResult] = useState<Simulation | null>(null);
  const { busy, error, run } = useAction();
  const capabilities = [...new Set(overview.connectors.flatMap((c) => c.capabilities))].sort();
  const vendors = [...new Set(overview.connectors.flatMap((c) => c.vendor ?? []))];
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const vendor = String(form.get("vendor"));
    run(async () => setResult(await api<Simulation>("POST", "/route/simulate", {
      category: form.get("category"), requires_strict_json: form.has("strict"),
      exclude_vendor: vendor === "" ? null : vendor, cooldown_pools: form.getAll("pool"),
    })));
  };
  return (
    <Panel title="Try the router">
      <form onSubmit={submit} className="simulator">
        <label>Task type<select name="category">{capabilities.map((c) => <option key={c} value={c}>{words(c)}</option>)}</select></label>
        <label>Exclude vendor<select name="vendor"><option value="">none</option>{vendors.map((v) => <option key={v}>{v}</option>)}</select></label>
        <label className="check"><input type="checkbox" name="strict" defaultChecked /> Needs structured output</label>
        <fieldset><legend>Pretend these pools are used up</legend>{overview.pools.map((p) => <label className="check" key={p.id}><input type="checkbox" name="pool" value={p.id} /> {words(p.id)}</label>)}</fieldset>
        <button className="primary" disabled={busy}>Find agent</button>
      </form>
      <ErrorNote error={error} />
      {result !== null && (
        <div className="result" aria-live="polite">
          <p>{result.selected !== null
            ? <>The task goes to <strong>{words(result.selected.id)}</strong>, paid from {words(result.selected.quota_pool)}.</>
            : result.suspended ? "Every suitable agent is cooling down. The task sleeps until the first pool is back." : "No connector can do this."}</p>
          <ul>{result.skipped.map((s) => <li key={s.connectorId}>{words(s.connectorId)}: {s.reason}</li>)}</ul>
        </div>
      )}
    </Panel>
  );
}

function SourceEditor({ title, path, onSaved }: { title: string; path: string; onSaved: () => void }) {
  const { data, error } = useResource<{ source: string }>(path);
  if (data === null) return <ErrorNote error={error} />;
  return <TextEditor key={path} title={title} initial={data.source} save={(source) => api("PUT", path, { source }).then(onSaved)} />;
}

function TextEditor({ title, initial, save }: { title: string; initial: string; save: (source: string) => Promise<unknown> }) {
  const [source, setSource] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const { busy, error, run } = useAction();
  return (
    <Panel title={title} aside={source === saved ? <span className="muted">Saved</span> : <span className="muted">Unsaved changes</span>}>
      <textarea className="code" rows={20} value={source} onChange={(e) => setSource(e.target.value)} aria-label={title} spellCheck={false} />
      <div className="buttons"><button className="primary" disabled={busy || source === saved} onClick={() => run(() => save(source).then(() => setSaved(source)))}>Save changes</button></div>
      <ErrorNote error={error} />
    </Panel>
  );
}

export function Skills() {
  const { data, error } = useResource<{ file: string; source: string }[]>("/skills");
  return (
    <>
      <h1>Skills</h1>
      <p className="lede">Handbooks that the hub adds to every prompt of the matching task type. When an agent keeps making a mistake, write the rule here.</p>
      <ErrorNote error={error} />
      {data?.map((s) => <TextEditor key={s.file} title={s.file} initial={s.source} save={(source) => api("PUT", `/skills/${s.file}`, { source })} />)}
    </>
  );
}

export function Secrets({ overview, reload }: { overview: Overview; reload: () => void }) {
  const { data, error, reload: reloadNames } = useResource<{ names: string[] }>("/vault");
  const action = useAction();
  const wanted = overview.connectors.flatMap((c) => c.missing.flatMap((m) => [...m.matchAll(/vault:\/\/(\w+)/g)].map((x) => ({ name: x[1]!, connector: c.id }))));
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    action.run(async () => {
      await api("PUT", `/vault/${String(form.get("name"))}`, { value: form.get("value") });
      element.reset();
      await reloadNames();
      reload();
    });
  };
  return (
    <>
      <h1>Secrets</h1>
      <p className="lede">API keys and bridge tokens, stored encrypted. The hub never shows a value again and removes it from agent output.</p>
      <Panel title="Set a secret">
        <form onSubmit={submit} className="narrow">
          <label>Name<input name="name" required pattern="[A-Z][A-Z0-9_]*" title="Capital letters, digits and underscores" list="wanted" autoComplete="off" /></label>
          <datalist id="wanted">{wanted.map((w) => <option key={w.connector + w.name} value={w.name} />)}</datalist>
          <label>Value<input name="value" type="password" required minLength={8} autoComplete="new-password" /></label>
          <button className="primary" disabled={action.busy}>Save secret</button>
          <ErrorNote error={action.error} />
        </form>
      </Panel>
      <Panel title="Stored">
        <ErrorNote error={error} />
        {data !== null && (data.names.length === 0 ? <p className="empty">No secrets stored yet.</p> : <ul>{data.names.map((n) => <li key={n}><code>{n}</code></li>)}</ul>)}
      </Panel>
      {wanted.length > 0 && <Panel title="Still missing"><ul>{wanted.map((w) => <li key={w.connector + w.name}><code>{w.name}</code> for {words(w.connector)}</li>)}</ul></Panel>}
    </>
  );
}

export function Activity() {
  const { data, error } = useResource<AuditEntry[]>("/audit", 3000);
  return (
    <>
      <h1>Activity</h1>
      <p className="lede">The append-only record of everything the hub and its agents did. Shows the latest 300 entries.</p>
      <ErrorNote error={error} />
      {data !== null && <AuditTable entries={data} showRun />}
    </>
  );
}
