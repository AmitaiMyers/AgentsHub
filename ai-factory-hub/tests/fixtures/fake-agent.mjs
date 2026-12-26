/**
 * Stand-in for a vendor CLI. Speaks the real NDJSON dialects of Claude Code and Codex.
 * usage: fake-agent.mjs <claude|codex|muse> <state directory> [prompt]
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";

const [dialect, stateDir, promptArgument] = process.argv.slice(2);
const prompt = promptArgument ?? (await text(process.stdin));
const mode = existsSync(join(stateDir, `${dialect}.mode`)) ? readFileSync(join(stateDir, `${dialect}.mode`), "utf8") : "ok";
const emit = (event) => console.log(JSON.stringify(event));
const role = prompt.includes("interview the founder") ? "interview" : prompt.includes("write the agile micro-spec") ? "spec" : prompt.includes("Task: independent review") ? "critic" : "worker";
appendFileSync(join(stateDir, "calls.log"), `${dialect} ${role} ${mode}\n`);
writeFileSync(join(stateDir, `${dialect}.env.json`), JSON.stringify(process.env));

if (mode === "rate_limited") {
  if (dialect === "claude") {
    emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
    emit({ type: "result", subtype: "success", is_error: true, result: "You've hit your limit" });
  } else {
    emit({ type: "turn.failed", error: { message: "You've hit your usage limit." } });
  }
  process.exit(1);
}
if (mode === "crash") {
  console.error("segmentation fault");
  process.exit(139);
}

const answers = {
  interview: () => ({ questions: [{ id: "audience", question: "Who reads the greeting?", why: "Sets the tone" }] }),
  spec: () => JSON.parse(readFileSync(join(stateDir, "spec.json"), "utf8")),
  critic: () => {
    const ids = [...prompt.matchAll(/^- \[([a-z0-9_-]+)\]/gm)].map((m) => m[1]);
    const bad = prompt.includes("+BUG");
    return { criteria: ids.map((id) => ({ id, passed: !bad, issue: bad ? "The greeting says BUG" : "" })) };
  },
  worker: () => {
    const file = /write (\S+\.txt)/.exec(prompt)[1];
    const fixed = prompt.includes("previous attempt was rejected") && !prompt.includes("NEVER-FIX");
    const guided = prompt.includes("Founder guidance: say hello");
    writeFileSync(file, `${(prompt.includes("START-BUGGY") && !fixed) || (prompt.includes("NEVER-FIX") && !guided) ? "BUG" : "hello"}\n`);
    return { summary: `Wrote ${file}`, fields: {}, files: [] };
  },
};
const answer = `Done.\n\n\`\`\`json\n${JSON.stringify(answers[role](), null, 2)}\n\`\`\``;
if (dialect === "claude") emit({ type: "result", subtype: "success", is_error: false, result: answer });
else if (dialect === "codex") emit({ type: "item.completed", item: { type: "agent_message", text: answer } });
else emit({ result: answer });
