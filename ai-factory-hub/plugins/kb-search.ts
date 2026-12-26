import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { PluginTool } from "../src/drivers/tools.ts";

const MAX_HITS = 20;

/** Example plugin: any module that exports `tools` like this can be listed in hub.connectors.yaml. */
export const tools: PluginTool[] = [
  {
    name: "search",
    description: "Find lines in the knowledge base (kb/) that contain every word of the query.",
    inputSchema: z.strictObject({ query: z.string().min(2) }),
    execute: async ({ query }: { query: string }, { hubRoot }) => {
      const words = query.toLowerCase().split(/\s+/);
      const root = join(hubRoot, "kb");
      const hits = readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter((path) => path.endsWith(".md"))
        .flatMap((path) =>
          readFileSync(join(root, path), "utf8")
            .split("\n")
            .map((line, index) => ({ line, location: `kb/${path}:${index + 1}` })),
        )
        .filter(({ line }) => words.every((word) => line.toLowerCase().includes(word)));
      return hits.length === 0 ? "No matches" : hits.slice(0, MAX_HITS).map((h) => `${h.location}: ${h.line.trim()}`).join("\n");
    },
  },
];
