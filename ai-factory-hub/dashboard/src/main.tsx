import { StrictMode, useEffect, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { api, session, useAction, useResource, type Overview } from "./api.ts";
import { Home } from "./Home.tsx";
import { RunPage } from "./RunPage.tsx";
import { Activity, Connectors, Secrets, Skills } from "./Settings.tsx";
import { ErrorNote } from "./ui.tsx";
import "./styles.css";

const PAGES = [["", "Runs"], ["connectors", "Connectors"], ["skills", "Skills"], ["secrets", "Secrets"], ["activity", "Activity"]] as const;

function useRoute(): string[] {
  const read = () => location.hash.replace(/^#\//, "").split("/");
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const update = () => { setRoute(read()); scrollTo(0, 0); };
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  return route[0] === "#" ? [""] : route;
}

function App() {
  const [page, id] = useRoute();
  const { data: overview, error, reload } = useResource<Overview>("/overview", 2500);
  const active = page === "runs" ? "" : page;
  const content = () => {
    if (overview === null) return error === null && <p className="empty">Loading</p>;
    if (page === "runs" && id !== undefined) return <RunPage key={id} id={id} approvals={overview.approvals.filter((a) => a.run_id === id)} />;
    if (page === "connectors") return <Connectors overview={overview} reload={reload} />;
    if (page === "skills") return <Skills />;
    if (page === "secrets") return <Secrets overview={overview} reload={reload} />;
    if (page === "activity") return <Activity />;
    return <Home overview={overview} reload={reload} />;
  };
  return (
    <>
      <nav aria-label="Main">
        <a className="brand" href="#/">AI Factory Hub</a>
        {PAGES.map(([path, label]) => <a key={path} href={`#/${path}`} aria-current={active === path ? "page" : undefined}>{label}</a>)}
        <button className="link" onClick={session.signOut}>Sign out</button>
      </nav>
      <main><ErrorNote error={error} />{content()}</main>
    </>
  );
}

function SignIn({ onDone }: { onDone: () => void }) {
  const { busy, error, run } = useAction();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    session.signIn(String(new FormData(event.currentTarget).get("token")).trim());
    run(() => api("GET", "/overview").then(onDone));
  };
  return (
    <main className="sign-in">
      <h1>AI Factory Hub</h1>
      <form onSubmit={submit}>
        <label>Founder token<input name="token" type="password" required autoFocus autoComplete="current-password" /></label>
        <p className="muted">It was printed by <code>npm run setup</code> and is stored in <code>.env</code>.</p>
        <button className="primary" disabled={busy}>Sign in</button>
        <ErrorNote error={error} />
      </form>
    </main>
  );
}

function Root() {
  const [signedIn, setSignedIn] = useState(session.token() !== null);
  return signedIn ? <App /> : <SignIn onDone={() => setSignedIn(true)} />;
}

createRoot(document.getElementById("root")!).render(<StrictMode><Root /></StrictMode>);
