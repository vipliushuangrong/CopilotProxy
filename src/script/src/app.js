import { Hono } from "hono";
import { config as startupConfig } from "./polyfill.js";
import { modelRegistry } from "./model-registry.js";
import { executeChat as defaultExecute } from "./provider-transport.js";
import { _crossReqReasoningCache } from "./reasoning-cache.js";
import { normalizeRequest, encodeEvents, cacheNativeReasoning, protocolError, errorBody } from "./protocol.js";
import { supplementCapabilities } from "./capability-profiles.js";

import { VERSION } from "./version.js";
export { VERSION };
const loopback = address => address === "::1" || address === "[::1]" || address === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(address ?? "") || /^::ffff:127\.\d+\.\d+\.\d+$/.test(address ?? "");
function management(c, lifecycle, mutate = false) {
  const peer = c.env?.incoming?.socket?.remoteAddress ?? c.env?.peerAddress ?? lifecycle.peerAddress?.(c.req.raw);
  if (!loopback(peer)) throw protocolError(403, "forbidden", "Management requires a loopback connection");
  if (!mutate) return;
  for (const value of [c.req.header("origin"), c.req.header("host") && `http://${c.req.header("host")}`]) {
    if (!value) continue;
    let local = false;
    try { local = loopback(new URL(value).hostname); } catch {}
    if (!local) throw protocolError(403, "forbidden", "Management requires a local origin and host");
  }
  if (c.req.header("sec-fetch-site") === "cross-site") throw protocolError(403, "forbidden", "Cross-site management is forbidden");
}
async function readBody(request, limit) {
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > limit) throw protocolError(413, "request_too_large", "Request exceeds the configured byte limit");
  const reader = request.body?.getReader();
  if (!reader) throw protocolError(400, "invalid_json", "A JSON request body is required");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0, text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw protocolError(413, "request_too_large", "Request exceeds the configured byte limit");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch (error) {
    if (error.status) throw error;
    throw protocolError(400, "invalid_json", "Invalid JSON object");
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function tag(model) { return { name: model.id, model: model.id, modified_at: new Date(model.fetchedAt).toISOString(), size: 0, digest: model.id, stale: model.stale }; }
function show(model) {
  const capabilities = Object.entries(model.capabilities).filter(([, value]) => value === true).map(([key]) => key === "chat" ? "completion" : key);
  const values = model.thinking.values?.filter(value => !["enabled", "disabled", "off"].includes(value)) ?? [];
  const knownThinking = model.capabilities.thinking !== false && (model.capabilities.thinking === true || values.length > 0);
  const thinkingDefault = model.thinking.default;
  // VS Code Copilot reads only model_info[general.architecture + ".context_length"].
  // This explicitly marked gateway namespace is not a claim about neural architecture.
  return { capabilities: [...new Set(capabilities)], model_info: {
    "general.architecture": "copilotproxy", "general.basename": model.apiModel,
    "copilotproxy.namespace_kind": "gateway_compatibility", "copilotproxy.provider": model.provider,
    ...(model.contextLength !== null ? { "general.context_length": model.contextLength, "copilotproxy.context_length": model.contextLength } : {}),
    ...(model.maxOutputTokens !== null ? { "general.max_output_tokens": model.maxOutputTokens } : {}) },
    ...(knownThinking ? { thinking: { values: [false, true, ...values],
      ...(thinkingDefault !== null ? { default: values.includes(thinkingDefault) ? thinkingDefault : !["none", "disabled", "off"].includes(thinkingDefault) } : {}) } } : {}),
    details: { family: model.provider }, stale: model.stale };
}

export function createApp({ config = startupConfig, registry = modelRegistry, executeChat = defaultExecute,
  reasoningStore = _crossReqReasoningCache, lifecycle = {} } = {}) {
  const app = new Hono();
  const active = new Map();
  lifecycle.abortAll = () => { for (const entry of active.values()) entry.controller.abort(); };
  let language = config.language;
  const body = c => readBody(c.req.raw, config.maxRequestBodyBytes);
  const models = async () => (await registry.list()).map(supplementCapabilities).filter(model => model.capabilities.chat !== false);
  async function resolve(id) {
    if (typeof id !== "string" || !id.trim()) throw protocolError(400, "missing_model", "An explicit model is required");
    await registry.list();
    const model = registry.resolve(id);
    if (!model) throw protocolError(404, "model_not_found", "Unknown model");
    return supplementCapabilities(model);
  }
  app.onError((error, c) => c.json(errorBody(error, c.req.path.startsWith("/api/") ? "ollama" : "openai"), error.status ?? 500));
  app.get("/", c => c.json({ service: "Snet", status: "running" }));
  app.get("/health", c => c.json({ status: "healthy", proxy_version: VERSION, uptime: process.uptime(), registry: registry.status() }));
  app.get("/api/version", c => c.json({ version: VERSION }));
  app.get("/version", async c => c.json({ proxy_version: VERSION, proxy_name: "Snet", supported_models: (await models()).map(m => m.id) }));
  for (const path of ["/api/tags", "/api/list", "/api/models"]) app.get(path, async c => c.json({ models: (await models()).map(tag) }));
  app.get("/v1/models", async c => c.json({ object: "list", data: (await models()).map(model => ({ id: model.id, object: "model", created: Math.floor(model.fetchedAt / 1000), owned_by: model.provider, ...show(model) })) }));
  app.post("/api/show", async c => { const data = await body(c); return c.json(show(await resolve(data.model ?? data.name))); });
  app.get("/api/ps", c => c.json({ models: [...new Map([...active.values()].filter(e => e.model).map(e => [e.model.id, { ...tag(e.model), active_requests: [...active.values()].filter(other => other.model?.id === e.model.id).length }])).values()] }));
  app.get("/api/stats", c => { management(c, lifecycle); return c.json({ uptime: process.uptime(), active_requests: active.size, concurrency: lifecycle.queueStats?.(), reasoning_cache: reasoningStore.size, registry: registry.status() }); });
  app.get("/api/language", c => c.json({ language }));
  app.post("/api/language", async c => { management(c, lifecycle, true); const data = await body(c); if (!["zh", "en"].includes(data.language)) throw protocolError(400, "invalid_language", "language must be zh or en"); language = data.language; lifecycle.setLanguage?.(language); return c.json({ language }); });
  app.post("/api/refresh", async c => { management(c, lifecycle, true); const models = await registry.refresh(); return c.json({ status: "refreshed", model_count: models.length, models: models.map(m => m.id) }); });
  app.post("/api/diagnostics", c => { management(c, lifecycle, true); return c.json({ status: "local_only", registry: registry.status(), active_requests: active.size, inference: "not_run" }); });
  app.post("/api/session/stop", async c => {
    management(c, lifecycle, true);
    const data = await body(c), sessionId = data.sessionId ?? data.session_id ?? data.id;
    if (typeof sessionId !== "string" || !sessionId) throw protocolError(400, "invalid_session", "sessionId is required");
    let count = 0;
    for (const entry of active.values()) if (entry.sessionId === sessionId) { entry.controller.abort(); count++; }
    return c.json({ ok: count > 0, sessionId, status: count ? "stopped" : "not_found", cancelled_requests: count }, count ? 200 : 404);
  });
  app.get("/stop", c => { management(c, lifecycle, true); setTimeout(() => { lifecycle.abortAll(); lifecycle.shutdown?.(); }, 25); return c.json({ status: "shutting down" }); });
  for (const path of ["/api/pull", "/api/push", "/api/copy", "/api/create", "/api/embed", "/api/embeddings"]) app.post(path, () => { throw protocolError(501, "unsupported_operation", "This operation is not supported by the cloud chat proxy"); });
  app.delete("/api/delete", () => { throw protocolError(501, "unsupported_operation", "Local model deletion is not supported"); });

  for (const [path, protocol, operation] of [["/api/chat", "ollama", "chat"], ["/api/generate", "ollama", "generate"], ["/v1/chat/completions", "openai", "chat"], ["/v1/completions", "openai", "completion"], ["/v1/engines/copilot-codex/completions", "openai", "completion"]]) {
    app.post(path, async c => {
      const controller = new AbortController(), token = {};
      const cancel = () => controller.abort();
      c.req.raw.signal.addEventListener("abort", cancel, { once: true });
      if (c.req.raw.signal.aborted) cancel();
      const entry = { controller };
      active.set(token, entry);
      let logDone, usage;
      const started = Date.now();
      const cleanup = () => {
        if (active.delete(token)) logDone?.(Date.now() - started, usage);
        c.req.raw.signal.removeEventListener("abort", cancel);
      };
      try {
        const data = await body(c);
        entry.model = await resolve(data.model);
        if (entry.model.capabilities.chat === false) throw protocolError(501, "unsupported_model", "This model does not support general chat");
        const request = normalizeRequest(data, protocol, operation, { model: entry.model, sessionId: c.req.header("x-session-id") });
        entry.sessionId = request.sessionId;
        const agent = c.req.header("user-agent") ?? "";
        const tag = /vscode|visualstudiocode/i.test(agent) ? "VSCode" : /visualstudio/i.test(agent) ? "VisualStudio" : "client";
        logDone = lifecycle.onRequest?.({ tag, provider: entry.model.provider, model: entry.model.id, ctxLen: entry.model.contextLength });
        return await encodeEvents(executeChat(request, { signal: controller.signal }), { protocol, operation,
          stream: protocol === "ollama" ? data.stream !== false : data.stream === true, model: entry.model.id,
          signal: controller.signal, onCancel: cancel, onFinish: cleanup,
          onDone: (message, event) => { usage = event.usage; if (protocol === "ollama") cacheNativeReasoning(request, message, config, reasoningStore); } });
      } catch (error) { cleanup(); throw error; }
    });
  }
  return app;
}
