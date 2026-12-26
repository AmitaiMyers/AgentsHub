/** Runs the Restate server on localhost only, with its data inside the project. */
import { spawn } from "node:child_process";
import { requireSupportedPlatform } from "../src/platform.ts";

requireSupportedPlatform(process.platform);
const child = spawn("npx", ["restate-server", "--base-dir", ".hub/restate"], {
  stdio: "inherit",
  env: {
    ...process.env,
    RESTATE_BIND_ADDRESS: "127.0.0.1:5122",
    RESTATE_INGRESS__BIND_ADDRESS: "127.0.0.1:8080",
    RESTATE_ADMIN__BIND_ADDRESS: "127.0.0.1:9070",
    DO_NOT_TRACK: "1",
  },
});
child.on("exit", (code) => process.exit(code ?? 1));
