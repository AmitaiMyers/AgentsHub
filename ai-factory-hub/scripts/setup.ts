/** Creates .env with fresh random keys. Never overwrites an existing file. */
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { requireSupportedPlatform } from "../src/platform.ts";

requireSupportedPlatform(process.platform);
const founderToken = randomBytes(24).toString("hex");
const content = `HUB_FOUNDER_TOKEN=${founderToken}\nHUB_VAULT_KEY=${randomBytes(32).toString("hex")}\n`;
writeFileSync(".env", content, { flag: "wx", mode: 0o600 });
console.log(`Created .env. Sign in to the dashboard with this founder token:\n\n  ${founderToken}\n`);
