import { loadConfig } from "./config.ts";
import { requireSupportedPlatform } from "./platform.ts";
import { startHub } from "./server.ts";

requireSupportedPlatform(process.platform);
const config = loadConfig(process.env);
const { hub, stop } = await startHub(config);
const waiting = hub.registry.current().connectors.filter((c) => hub.missingSetup(c).length > 0);
console.log(`AI Factory Hub: ${config.publicUrl} (MCP at ${config.publicUrl}/mcp)`);
for (const connector of waiting) console.log(`  not ready: ${connector.id} (${hub.missingSetup(connector).join(", ")})`);

for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void stop().then(() => process.exit(0)));
