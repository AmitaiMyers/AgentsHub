/**
 * Claude Code PreToolUse hook: applies the hub's path and secret rules to tools that run inside the
 * CLI session. Exit code 2 blocks the call, so every unexpected error blocks too (fail closed).
 */
import { homedir } from "node:os";
import { text } from "node:stream/consumers";
import { basename, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { isInside, realPath } from "../core/guardrail.ts";

const block = (reason: string): never => {
  process.stderr.write(`Blocked by the AI Factory guardrail: ${reason}\n`);
  process.exit(2);
};
process.on("uncaughtException", (error) => block(error.message));

const EnvSchema = z.object({ HUB_ROOT: z.string().min(1), HUB_SANDBOX: z.string().min(1) });
const InputSchema = z.object({ tool_name: z.string(), tool_input: z.record(z.string(), z.unknown()) });
const PATH_ARGUMENTS = ["file_path", "path", "notebook_path"];
/** Catches accidents and simple attempts. It is no sandbox: run the hub in a container for that. */
const FORBIDDEN_IN_SHELL = /secrets\.enc|audit\.db|hub\.connectors\.yaml|(?:^|[\s/"'=])\.env\b|\/(?:protected|vault)\/|\bgit\s+push\b|\bdrop\s+(?:table|database)\b/i;

const env = EnvSchema.parse(process.env);
const { tool_name, tool_input } = InputSchema.parse(JSON.parse(await text(process.stdin)));
const sandbox = realPath(env.HUB_SANDBOX);

for (const name of PATH_ARGUMENTS) {
  const value = tool_input[name];
  if (typeof value !== "string") continue;
  const target = realPath(resolve(sandbox, value.replace(/^~(?=\/|$)/, homedir())));
  if (!isInside(sandbox, target)) block(`${value} is outside the sandbox`);
  if (basename(target) === ".env" || relative(sandbox, target).split(sep).includes("protected")) block(`${value} is protected`);
}
if (tool_name === "Bash" && FORBIDDEN_IN_SHELL.test(String(tool_input["command"]))) block("the command touches a protected resource");
