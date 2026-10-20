import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { config } from "./polyfill.js";
import { getRuntime } from "./config.js";
import { modelRegistry } from "./model-registry.js";
import { ModelConcurrencyManager } from "./concurrency.js";
import { _crossReqReasoningCache } from "./reasoning-cache.js";
import { shutdown as clearSessions } from "./session-tracker.js";
import { setLanguage } from "./i18n.js";
import { createApp } from "./app.js";
import { reqLog, setPlainMode } from "./logger.js";
import { handleServiceCommand } from "./win-service.js";

// HTTP adapters provide trusted peer information and disconnect signals. Config
// is the one captured startup snapshot; this module never reparses environment.
export async function startServer({ runtime = getRuntime(), serverConfig = config,
  registry = modelRegistry, executeChat, reasoningStore = _crossReqReasoningCache } = {}) {
  const manager = ModelConcurrencyManager.getInstance();
  const lifecycle = { queueStats: () => manager.getStats(), setLanguage, onRequest: serverConfig.requestLog ? reqLog : undefined };
  const app = createApp({ config: serverConfig, registry, executeChat, reasoningStore, lifecycle });
  let server, closing;
  const close = () => closing ??= (async () => {
    lifecycle.abortAll();
    if (runtime === "bun") await server.stop(true);
    else await new Promise(resolveClose => { server.close(resolveClose); server.closeAllConnections(); });
    reasoningStore.clear();
    clearSessions();
  })();
  lifecycle.shutdown = () => { void close(); };
  if (runtime === "bun") {
    server = Bun.serve({ hostname: serverConfig.host, port: serverConfig.port, idleTimeout: 0,
      maxRequestBodySize: serverConfig.maxRequestBodyBytes,
      fetch: (request, bunServer) => app.fetch(request, { peerAddress: bunServer.requestIP(request)?.address }) });
  } else {
    const { serve } = await import("@hono/node-server");
    server = serve({ hostname: serverConfig.host, port: serverConfig.port, fetch: app.fetch });
    await once(server, "listening"); // EADDRINUSE rejects; never stop the owner.
  }
  await registry.list();
  return { app, server, close, lifecycle, port: runtime === "bun" ? server.port : server.address().port };
}

async function main() {
  const command = await handleServiceCommand(process.argv.slice(2));
  if (command.handled) { process.exitCode = command.exitCode; return; }
  setPlainMode(true);
  const running = await startServer();
  console.log(`[Snet] listening http://${config.host}:${running.port} (${getRuntime()})`);
  let stopping = false;
  const shutdown = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    await running.close();
    process.exitCode = code;
    process.stdin.pause();
  };
  running.lifecycle.shutdown = () => { void shutdown(); };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => { void shutdown(); });
  if (process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", text => {
      const command = text.trim().toLowerCase();
      if (["stop", "s", "exit", "quit", "q"].includes(command)) void shutdown();
      else if (["restart", "r"].includes(command)) void shutdown(42);
      else if (["update", "u"].includes(command)) void shutdown(43);
    });
  }
}
const isMain = import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href);
if (isMain) main().catch(error => {
  // Codes identify bind/config failures without logging credentials or bodies.
  console.error(`[Snet] startup failed: ${error.code ?? "startup_error"}`);
  process.exitCode = 1;
});
