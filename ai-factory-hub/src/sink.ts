import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Artifact, GoalSeed, MicroSpec } from "./core/contracts.ts";
import type { Hub } from "./core/hub.ts";
import { git, Workspace } from "./core/workspace.ts";

export interface Delivery {
  directory: string;
  /** Branch pushed to the founder's repository, or null when the run had no repository. */
  branch: string | null;
}

/**
 * Commits the verified output of a whole run at once. Every artifact needs a passing verdict;
 * the final rename makes the deliverable appear complete or not at all.
 */
export async function commitDeliverable(
  hub: Hub,
  run: { id: string; goal: GoalSeed; spec: MicroSpec; artifactRefs: string[] },
): Promise<Delivery> {
  const unverified = run.artifactRefs.filter((ref) => !hub.store.hasPassingVerdict(ref));
  if (unverified.length > 0 || run.artifactRefs.length !== run.spec.nodes.length)
    throw new Error(`NEVER_DO: refusing to commit unverified output (${unverified.join(", ") || "missing nodes"})`);

  const directory = join(hub.config.root, "deliverables", run.id);
  const branch = run.goal.repo_path === null ? null : `factory/${run.id}`;
  if (existsSync(directory)) return { directory, branch }; // a replay after a crash; already delivered

  const artifacts = run.artifactRefs.map((ref) => hub.store.getArtifact(ref).body as Artifact);
  const workspace = new Workspace(hub.config.root, `${run.id}--sink`);
  await workspace.prepare(run.goal.repo_path, artifacts.map((a) => a.patch));

  const staging = `${directory}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(join(staging, "records"), { recursive: true });
  for (const artifact of artifacts)
    writeFileSync(join(staging, "records", `${artifact.nodeId}.json`), JSON.stringify({ summary: artifact.summary, fields: artifact.fields }, null, 2));
  writeFileSync(join(staging, "SUMMARY.md"), summaryOf(run.spec, artifacts));

  if (branch === null) {
    cpSync(workspace.dir, join(staging, "files"), { recursive: true, filter: (path) => path !== join(workspace.dir, ".git") });
  } else {
    await git(workspace.dir, ["checkout", "--quiet", "-b", branch]);
    await git(workspace.dir, ["add", "--all"]);
    await git(workspace.dir, ["commit", "--quiet", "--allow-empty", "--message", run.spec.title]);
    await git(workspace.dir, ["push", "--quiet", "--force", "origin", branch]); // the branch belongs to this run only
  }
  renameSync(staging, directory);
  workspace.remove();
  return { directory, branch };
}

function summaryOf(spec: MicroSpec, artifacts: Artifact[]): string {
  const sections = artifacts.map((a) => `## ${spec.nodes.find((n) => n.id === a.nodeId)!.title}\n\n${a.summary}`);
  return `# ${spec.title}\n\n${sections.join("\n\n")}\n`;
}
