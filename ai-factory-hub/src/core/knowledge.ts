import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { HubError } from "./errors.ts";

const FrontmatterSchema = z.strictObject({ capability: z.string().min(1), version: z.number().int().positive() });
export interface Skill {
  file: string;
  capability: string;
  version: number;
  body: string;
}

const SKILL_FILE = /^[a-z][a-z0-9_]*\.md$/;

/** HUB.md constitution plus the vendor-neutral skill handbooks and knowledge base. */
export class Knowledge {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
    if (!existsSync(join(root, "HUB.md"))) throw new Error(`HUB.md is missing in ${root}; the hub does not start without it`);
    this.skills();
  }

  constitution(): string {
    return readFileSync(join(this.root, "HUB.md"), "utf8");
  }

  skills(): Skill[] {
    return readdirSync(join(this.root, "skills"))
      .filter((file) => file.endsWith(".md"))
      .sort()
      .map((file) => parseSkill(file, readFileSync(join(this.root, "skills", file), "utf8")));
  }

  /** The highest version wins, so a patched handbook takes effect on the next call. */
  skillFor(capability: string): Skill | null {
    const matching = this.skills().filter((s) => s.capability === capability);
    return matching.sort((a, b) => b.version - a.version)[0] ?? null;
  }

  saveSkill(file: string, source: string): void {
    if (!SKILL_FILE.test(file)) throw new HubError(400, "Skill files must look like build_site_v3.md");
    parseSkill(file, source);
    const path = join(this.root, "skills", file);
    writeFileSync(`${path}.tmp`, source);
    renameSync(`${path}.tmp`, path);
  }

  skillSource(file: string): string {
    if (!SKILL_FILE.test(file)) throw new HubError(400, "Invalid skill file name");
    const path = join(this.root, "skills", file);
    if (!existsSync(path)) throw new HubError(404, `Unknown skill '${file}'`);
    return readFileSync(path, "utf8");
  }

  /** Every text file under kb/, for the planner. */
  library(): { path: string; content: string }[] {
    return readdirSync(join(this.root, "kb"), { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".md"))
      .sort()
      .map((path) => ({ path: `kb/${path}`, content: readFileSync(join(this.root, "kb", path), "utf8") }));
  }
}

function parseSkill(file: string, source: string): Skill {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(source.replaceAll("\r\n", "\n")); // Windows editors save CRLF
  if (match === null) throw new HubError(400, `Skill '${file}' needs a frontmatter block with capability and version`);
  const meta = FrontmatterSchema.safeParse(parse(match[1]!));
  if (!meta.success) throw new HubError(400, `Skill '${file}': ${z.prettifyError(meta.error)}`);
  return { file, ...meta.data, body: match[2]!.trim() };
}
