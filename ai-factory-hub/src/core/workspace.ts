import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isInside, realPath } from "./guardrail.ts";
import { childEnv, runProcess } from "./process.ts";

const GIT_TIMEOUT_MS = 5 * 60_000;
const IDENTITY = {
  GIT_AUTHOR_NAME: "AI Factory Hub",
  GIT_AUTHOR_EMAIL: "hub@localhost",
  GIT_COMMITTER_NAME: "AI Factory Hub",
  GIT_COMMITTER_EMAIL: "hub@localhost",
};

export async function git(cwd: string, args: readonly string[], stdin?: string): Promise<string> {
  const result = await runProcess({
    command: ["git", ...args],
    cwd,
    env: { ...childEnv(), ...IDENTITY, GIT_TERMINAL_PROMPT: "0" },
    ...(stdin === undefined ? {} : { stdin }),
    timeoutMs: GIT_TIMEOUT_MS,
  });
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.failure ?? result.stderr.trim()}`);
  return result.stdout;
}

/**
 * An isolated directory for one node. Changes are tracked in a second git directory outside the
 * sandbox, so an agent cannot run code in the hub by editing .git/config or hooks.
 */
export class Workspace {
  readonly dir: string;
  private readonly trackingDir: string;

  constructor(root: string, id: string) {
    this.dir = join(root, "sandbox", id);
    this.trackingDir = join(root, ".hub", "tracking", id);
  }

  /** Recreates the directory: repository HEAD (or empty), then the patches of finished upstream nodes. */
  async prepare(repoPath: string | null, upstreamPatches: readonly string[]): Promise<void> {
    this.remove();
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(this.trackingDir, { recursive: true });
    if (repoPath === null) await git(this.dir, ["init", "--quiet"]);
    else await git(this.dir, ["clone", "--quiet", "--no-hardlinks", repoPath, "."]);
    await git(this.dir, ["init", "--quiet", "--bare", this.trackingDir]);
    await this.track(["add", "--all"]);
    await this.track(["commit", "--quiet", "--allow-empty", "--message", "source"]);
    for (const patch of upstreamPatches) await this.applyPatch(patch);
    await this.track(["add", "--all"]);
    await this.track(["commit", "--quiet", "--allow-empty", "--message", "base"]);
  }

  async applyPatch(patch: string): Promise<void> {
    if (patch !== "") await this.track(["apply", "--3way", "--whitespace=nowarn", "-"], patch);
  }

  /** Returns the path that would leave the workspace (nothing after it is written), or null. */
  writeFiles(files: readonly { path: string; content: string }[]): string | null {
    for (const file of files) {
      const target = realPath(resolve(this.dir, file.path));
      const inside = isInside(realPath(this.dir), target) && !isInside(join(realPath(this.dir), ".git"), target);
      if (!inside) return file.path;
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    return null;
  }

  /** Reads the named files. Missing files and links that leave the workspace are reported as such in the content. */
  readFiles(paths: readonly string[]): { path: string; content: string }[] {
    return paths.map((path) => {
      const target = realPath(resolve(this.dir, path));
      const readable = isInside(realPath(this.dir), target) && existsSync(target) && statSync(target).isFile();
      return { path, content: readable ? readFileSync(target, "utf8") : "(this file does not exist)" };
    });
  }

  /** Everything the node changed since prepare(), as a binary-safe git patch. */
  async collectPatch(): Promise<string> {
    await this.track(["add", "--all"]);
    return this.track(["diff", "--cached", "--binary", "--no-ext-diff", "HEAD"]);
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
    rmSync(this.trackingDir, { recursive: true, force: true });
  }

  private track(args: readonly string[], stdin?: string): Promise<string> {
    return git(this.dir, [`--git-dir=${this.trackingDir}`, `--work-tree=${this.dir}`, ...args], stdin);
  }
}
