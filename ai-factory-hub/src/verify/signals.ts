import type { SpecNode } from "../core/contracts.ts";
import { childEnv, runProcess } from "../core/process.ts";
import type { Workspace } from "../core/workspace.ts";

const CHECK_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_TAIL_CHARS = 4000;

/** Pillar 1: deterministic $0 checks. Runs the spec's commands in the workspace and returns the failures. */
export async function runExternalSignals(node: SpecNode, workspace: Workspace, checkImage: string | null): Promise<string[]> {
  const issues: string[] = [];
  for (const check of node.checks) {
    const command =
      checkImage === null
        ? check.command
        : ["docker", "run", "--rm", "--network", "none", "--volume", `${workspace.dir}:/work`, "--workdir", "/work", checkImage, ...check.command];
    const result = await runProcess({ command, cwd: workspace.dir, env: childEnv(), timeoutMs: CHECK_TIMEOUT_MS });
    if (result.code === 0) continue;
    const output = `${result.stdout}\n${result.stderr}`.trim().slice(-OUTPUT_TAIL_CHARS);
    issues.push(`Check '${check.name}' failed (${result.failure ?? `exit code ${result.code}`}): ${output}`);
  }
  return issues;
}
