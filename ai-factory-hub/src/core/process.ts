import { spawn } from "node:child_process";

export interface ProcessResult {
  /** Null when the process could not start or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why the process did not run to completion, or null. */
  failure: string | null;
}

export interface ProcessRequest {
  command: readonly string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
  onLine?: (line: string) => void;
}

const INHERITED_ENV = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS",
];

/** Child processes get an allowlist, never the hub's own vault key, founder token or API keys. */
export function childEnv(extraNames: readonly string[] = []): Record<string, string> {
  return Object.fromEntries(
    [...INHERITED_ENV, ...extraNames].flatMap((name) => {
      const value = process.env[name];
      return value === undefined ? [] : [[name, value] as const];
    }),
  );
}

/** Runs a command without a shell. Failures are returned, not thrown; a timeout kills the whole process group. */
export function runProcess(request: ProcessRequest): Promise<ProcessResult> {
  const [file, ...args] = request.command;
  return new Promise((resolve) => {
    const child = spawn(file!, args, { cwd: request.cwd, env: request.env, detached: true, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    let pending = "";
    let failure: string | null = null;
    const timer = setTimeout(() => {
      failure = `timed out after ${Math.round(request.timeoutMs / 1000)}s`;
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, "SIGKILL");
      child.stdout.destroy(); // a detached grandchild may still hold the pipes open
      child.stderr.destroy();
    }, request.timeoutMs);
    const finish = (code: number | null) => {
      clearTimeout(timer);
      if (pending !== "") request.onLine?.(pending);
      resolve({ code, stdout, stderr, failure });
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      const lines = (pending + chunk).split("\n");
      pending = lines.pop()!;
      lines.filter((line) => line.trim() !== "").forEach((line) => request.onLine?.(line));
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      failure = error.message;
      finish(null);
    });
    child.on("close", finish);
    child.stdin.on("error", () => undefined); // the child may exit without reading its input
    child.stdin.end(request.stdin ?? "");
  });
}
