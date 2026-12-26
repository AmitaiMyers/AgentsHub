import { createServer, type Http2Server, type ServerHttp2Session } from "node:http2";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import * as restate from "@restatedev/restate-sdk";
import type { Config } from "./config.ts";
import { createFactoryRun } from "./core/factory-run.ts";
import { Hub } from "./core/hub.ts";
import { Engine } from "./core/ingress.ts";
import { quotaPoolObject } from "./core/router.ts";
import { createToolCallWorkflow } from "./core/tool-call.ts";
import { createNodeOrchestrator } from "./core/workflow.ts";
import { createApp } from "./http/app.ts";

export interface RunningHub {
  hub: Hub;
  stop: () => Promise<void>;
}

/** Starts the durable services and the HTTP server, then registers the services with Restate. */
export async function startHub(config: Config): Promise<RunningHub> {
  const hub = new Hub(config);
  const orchestrator = createNodeOrchestrator(hub);
  const services = await listen(
    createServer(
      restate.createEndpointHandler({
        services: [quotaPoolObject, orchestrator, createFactoryRun(hub, orchestrator), createToolCallWorkflow(hub)],
      }),
    ),
    config.servicePort,
    config.host,
  );
  // Restate keeps its HTTP/2 connections open, so they are tracked to be closed on shutdown.
  const sessions = new Set<ServerHttp2Session>();
  services.on("session", (session) => {
    sessions.add(session);
    session.once("close", () => sessions.delete(session));
  });
  const app = createApp(hub, new Engine(config.restateIngressUrl));
  const http = serve({ fetch: app.fetch, port: config.port, hostname: config.host }) as Server;
  await registerServices(config);

  const stop = async () => {
    const closed = Promise.all([services, http].map((server) => new Promise((resolve) => server.close(resolve))));
    sessions.forEach((session) => session.destroy());
    http.closeAllConnections();
    await closed;
    await hub.tools.close();
    hub.store.close();
  };
  return { hub, stop };
}

function listen(server: Http2Server, port: number, host: string): Promise<Http2Server> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

async function registerServices(config: Config): Promise<void> {
  const response = await fetch(`${config.restateAdminUrl}/deployments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ uri: config.serviceUrl, force: true }),
  }).catch(() => null);
  if (response === null) throw new Error(`Restate is not reachable at ${config.restateAdminUrl} (start it with: npm run restate)`);
  if (!response.ok) throw new Error(`Restate rejected the hub services: ${await response.text()}`);
}
