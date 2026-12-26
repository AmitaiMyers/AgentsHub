/** Usage: npm run vault -- set NAME   (reads the value from stdin)  |  npm run vault -- list */
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { loadConfig } from "../src/config.ts";
import { Vault } from "../src/core/vault.ts";

const [action, name] = process.argv.slice(2);
const config = loadConfig(process.env);
const vault = new Vault(join(config.root, "vault", "secrets.enc"), config.vaultKey);

if (action === "list") {
  console.log(vault.names().join("\n"));
} else if (action === "set" && name !== undefined) {
  if (process.stdin.isTTY) console.error(`Paste the value for ${name}, press Enter, then Ctrl+D:`);
  vault.set(name, (await text(process.stdin)).trim());
  console.log(`Stored vault://${name}`);
} else {
  throw new Error("Usage: npm run vault -- set NAME | list");
}
