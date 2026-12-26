import { z } from "zod";
import { isWorker, type Manifest } from "./registry.ts";

const SlugSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/, "must be a short lowercase slug");
const RelativePathSchema = z
  .string()
  .min(1)
  .refine((path) => !path.startsWith("/") && !path.split("/").includes(".."), "must stay inside the workspace");

export const GoalSeedSchema = z.strictObject({
  goal: z.string().min(10),
  constraints: z.string().default(""),
  budget_usd: z.number().positive(),
  risk: z.enum(["low", "medium", "high"]),
  /** Absolute path of a local git repository to work on. Null starts from an empty workspace. */
  repo_path: z.string().startsWith("/").nullable().default(null),
});
export type GoalSeed = z.infer<typeof GoalSeedSchema>;

export const InterviewSchema = z.strictObject({
  questions: z.array(z.strictObject({ id: SlugSchema, question: z.string().min(1), why: z.string() })).max(7),
});
export type Interview = z.infer<typeof InterviewSchema>;
export const AnswersSchema = z.record(z.string(), z.string().min(1));
export type Answers = z.infer<typeof AnswersSchema>;

const OutputFieldSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  type: z.enum(["string", "number", "boolean", "string_list"]),
  description: z.string(),
});
export type OutputField = z.infer<typeof OutputFieldSchema>;

export const RubricSchema = z.array(z.strictObject({ id: SlugSchema, criterion: z.string().min(1) })).min(1);
export type Rubric = z.infer<typeof RubricSchema>;

export const SpecNodeSchema = z.strictObject({
  id: SlugSchema,
  title: z.string().min(1),
  category: z.string().min(1),
  lane: z.enum(["strict", "normalized"]),
  instructions: z.string().min(1),
  depends_on: z.array(SlugSchema),
  rubric: RubricSchema,
  output_fields: z.array(OutputFieldSchema),
  context_paths: z.array(RelativePathSchema),
  checks: z.array(z.strictObject({ name: z.string().min(1), command: z.array(z.string()).min(1) })),
  max_attempts: z.number().int().min(1).max(5),
});
export type SpecNode = z.infer<typeof SpecNodeSchema>;

export const MicroSpecSchema = z.strictObject({
  title: z.string().min(1),
  nodes: z.array(SpecNodeSchema).min(1).max(12),
});
export type MicroSpec = z.infer<typeof MicroSpecSchema>;

const FileSchema = z.strictObject({ path: RelativePathSchema, content: z.string() });

export const CriticSchema = z.strictObject({
  criteria: z.array(z.strictObject({ id: z.string(), passed: z.boolean(), issue: z.string() })),
});

export interface Artifact {
  nodeId: string;
  summary: string;
  fields: Record<string, unknown>;
  /** Git patch of every file the node changed. Empty when it changed none. */
  patch: string;
  /** Reference to the untouched reply for Lane B, null for Lane A. */
  rawRef: string | null;
}

const FIELD_TYPES = {
  string: () => z.string(),
  number: () => z.number(),
  boolean: () => z.boolean(),
  string_list: () => z.array(z.string()),
};

function fieldsSchema(fields: readonly OutputField[]) {
  return z.strictObject(Object.fromEntries(fields.map((f) => [f.name, FIELD_TYPES[f.type]().describe(f.description)])));
}

/** What a strict (Lane A) worker must answer with. */
export function workerOutputSchema(fields: readonly OutputField[]) {
  return z.strictObject({ summary: z.string().min(1), fields: fieldsSchema(fields), files: z.array(FileSchema) });
}

/** What the Lane B normalizer must extract, with a verbatim quote behind every field. */
export function normalizerOutputSchema(fields: readonly OutputField[]) {
  return z.strictObject({
    summary: z.string().min(1),
    fields: fieldsSchema(fields),
    evidence: z.array(z.strictObject({ field: z.string(), quote: z.string().min(1) })),
  });
}

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...body } = z.toJSONSchema(schema) as Record<string, unknown>;
  return body;
}

export type ParsedReply<T> = { ok: true; value: T } | { ok: false; error: string };

/** Accepts bare JSON or a reply whose last fenced block / outermost braces hold the JSON. */
export function parseReply<T>(schema: z.ZodType<T>, text: string): ParsedReply<T> {
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)].at(-1)?.[1];
  const braces = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const parsed = [text, braces, fenced].map(parseJson).find((candidate) => candidate !== undefined);
  if (parsed === undefined) return { ok: false, error: "The reply contains no valid JSON object" };
  const result = schema.safeParse(parsed);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: `The reply does not match the output contract: ${z.prettifyError(result.error)}` };
}

const JsonObjectText = z.string().transform((text, ctx): object => {
  // JSON.parse has no non-throwing form; this is the single place where its exception becomes a value.
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) return value;
  } catch {
    // reported below
  }
  ctx.addIssue({ code: "custom", message: "not a JSON object" });
  return z.NEVER;
});

export function parseJson(text: string | undefined): object | undefined {
  return JsonObjectText.safeParse(text).data;
}

/** Fail-fast lock check: returns every reason the spec cannot be executed (empty means valid). */
export function findSpecIssues(spec: MicroSpec, manifest: Manifest): string[] {
  const issues: string[] = [];
  const ids = spec.nodes.map((n) => n.id);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  issues.push(...duplicates.map((id) => `Duplicate node id '${id}'`));

  const workers = manifest.connectors.filter(isWorker);
  for (const node of spec.nodes) {
    for (const dep of node.depends_on) if (!ids.includes(dep)) issues.push(`Node '${node.id}' depends on unknown node '${dep}'`);
    const capable = workers.filter((w) => w.capabilities.includes(node.category));
    if (capable.length === 0) issues.push(`Node '${node.id}' uses unregistered capability '${node.category}'`);
    else if (node.lane === "strict" && !capable.some((w) => w.lane === "strict"))
      issues.push(`Node '${node.id}' is strict, but no strict connector offers '${node.category}'`);
    const rubricIds = node.rubric.map((r) => r.id);
    if (new Set(rubricIds).size !== rubricIds.length) issues.push(`Node '${node.id}' has duplicate rubric ids`);
  }
  if (issues.length === 0 && topologicalOrder(spec.nodes).length !== spec.nodes.length)
    issues.push("The node graph contains a cycle");
  return issues;
}

/** Dependencies first. Nodes on a cycle are left out, which is how cycles are detected. */
export function topologicalOrder(nodes: readonly SpecNode[]): SpecNode[] {
  const ordered: SpecNode[] = [];
  const done = new Set<string>();
  for (;;) {
    const ready = nodes.filter((n) => !done.has(n.id) && n.depends_on.every((dep) => done.has(dep)));
    if (ready.length === 0) return ordered;
    ordered.push(...ready);
    ready.forEach((n) => done.add(n.id));
  }
}

/** Every direct and indirect dependency of a node, dependencies first. */
export function upstreamOf(nodes: readonly SpecNode[], nodeId: string): SpecNode[] {
  const needed = new Set<string>();
  const visit = (id: string) => {
    const node = nodes.find((n) => n.id === id);
    if (node === undefined) throw new Error(`Unknown node '${id}'`);
    for (const dep of node.depends_on) {
      if (needed.has(dep)) continue;
      needed.add(dep);
      visit(dep);
    }
  };
  visit(nodeId);
  return topologicalOrder(nodes).filter((n) => needed.has(n.id));
}
