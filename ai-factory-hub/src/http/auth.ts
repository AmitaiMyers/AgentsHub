import { createHash, timingSafeEqual } from "node:crypto";
import type { Hub } from "../core/hub.ts";

/** Constant-time comparison. Hashing first hides the length as well. */
export function sameSecret(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function bearerToken(header: string | undefined): string | null {
  return /^Bearer (.+)$/i.exec(header ?? "")?.[1] ?? null;
}

/** The connector a /mcp token belongs to: a configured pull agent or a CLI session the hub started. */
export function identifyAgent(hub: Hub, token: string): string | null {
  const session = [...hub.sessionTokenOwners()].find(([, value]) => sameSecret(value, token));
  if (session !== undefined) return session[0];
  const pull = hub.registry
    .current()
    .connectors.find((c) => c.driver === "hub_mcp_pull" && hub.vault.has(c.token_ref) && sameSecret(hub.vault.resolve(c.token_ref), token));
  return pull?.id ?? null;
}
