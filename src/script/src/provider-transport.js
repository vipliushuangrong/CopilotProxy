import { createHash } from "node:crypto";
import { config as startupConfig } from "./polyfill.js";
import { ModelConcurrencyManager } from "./concurrency.js";
import { normalizeMessages } from "./message-pipeline.js";
import { normalizeToolCall } from "./tool-extractor.js";
import { compressToolDefinitions, validateCompressionLevel } from "./token-optimizer.js";
import { restoreReasoningHistory } from "./reasoning-replay.js";
import { _crossReqReasoningCache, createReasoningHistory } from "./reasoning-cache.js";
import { parseSSE, SSE_DONE, readUpstreamBytes, abortError } from "./sse-parser.js";

const MAX_TIMER = 2147483647;
export class APIError extends Error {
  constructor(status, body = "", message = `Upstream HTTP ${status}`, retriesExhausted = false, code = "upstream_error") {
    super(message);
    this.name = "APIError"; this.status = status; this.body = body;
    this.code = code; this._retriesExhausted = retriesExhausted;
  }
}
const invalid = (code, message) => new APIError(400, "", message, false, code);
const malformed = message => new APIError(502, "", message, false, "invalid_upstream_response");
const digest = value => createHash("sha256").update(value).digest("hex");
function returnedToolCall(call, tools) {
  try { return normalizeToolCall(call, { tools }); }
  catch { throw malformed("Upstream returned an invalid native tool call"); }
}
function timerValue(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER) throw new RangeError("timeout must be an integer between 1 and 2147483647");
  return value;
}
function redact(text, keys) {
  for (const key of keys) if (key) text = text.split(key).join("[REDACTED]");
  return text;
}
function thinkingControls(request, body) {
  const descriptor = request.model;
  const levels = descriptor.thinking?.values;
  const modes = [];
  const think = request.think;
  if (think !== undefined && think !== null) {
    if (typeof think !== "boolean" && (typeof think !== "string" || !levels?.includes(think))) {
      throw invalid("unsupported_thinking", "Thinking must be a boolean, null or an officially declared effort level");
    }
    modes.push(think !== false && think !== "none");
    if (typeof think === "string") {
      if (body.reasoning_effort != null && body.reasoning_effort !== think) throw invalid("conflicting_thinking", "Conflicting thinking effort controls");
      body.reasoning_effort = think;
    }
  }
  if (body.reasoning_effort != null) {
    if (body.reasoning_effort !== "none" && !levels?.includes(body.reasoning_effort)) throw invalid("unsupported_thinking", "Effort level is not declared by this model");
    modes.push(body.reasoning_effort !== "none");
  }
  if (body.thinking !== undefined) {
    if (!body.thinking || !["enabled", "disabled"].includes(body.thinking.type)) throw invalid("unsupported_thinking", "Invalid provider thinking control");
    modes.push(body.thinking.type === "enabled");
  }
  if (modes.some(value => value !== modes[0])) throw invalid("conflicting_thinking", "Conflicting thinking controls");
  const explicit = modes[0];
  if (explicit === true && descriptor.capabilities?.thinking === false) throw invalid("unsupported_thinking", "This model does not support thinking");
  if (explicit !== undefined && body.thinking === undefined) body.thinking = { type: explicit ? "enabled" : "disabled" };
  const fallback = descriptor.thinking?.default;
  return explicit ?? (fallback != null && !["none", "disabled", "off"].includes(fallback));
}
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError(signal)); return; }
    const finish = () => { signal.removeEventListener("abort", cancel); resolve(); };
    const timer = setTimeout(finish, Math.min(MAX_TIMER, ms));
    const cancel = () => { clearTimeout(timer); signal.removeEventListener("abort", cancel); reject(abortError(signal)); };
    signal.addEventListener("abort", cancel, { once: true });
  });
}
async function readText(response, options) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  for await (const bytes of readUpstreamBytes(response.body, options)) text += decoder.decode(bytes, { stream: true });
  return text + decoder.decode();
}
function retryDelay(response, attempt, config) {
  const header = response.headers.get("retry-after");
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(MAX_TIMER, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.min(MAX_TIMER, Math.max(0, date - Date.now()));
  }
  return Math.min(MAX_TIMER, config.retryBaseDelayMs * 2 ** attempt);
}

/**
 * CanonicalRequest: {model:ModelDescriptor,messages,tools?,parameters?,think?,
 * sessionId?,upstreamStream?:boolean,compressionLevel?:'off'|'lite'}.
 * ProxyEvent: {type:'text'|'thinking',text} | {type:'tool_delta',index,delta} |
 * {type:'done',finishReason,usage?,message,id?,created?}.
 * done.message is a bounded complete native assistant message, not a delta.
 */
export function createProviderTransport({ config = startupConfig, fetchImpl = globalThis.fetch,
  manager = ModelConcurrencyManager.getInstance(), reasoningStore = _crossReqReasoningCache } = {}) {
  return (request, options = {}) => {
    const controller = new AbortController();
    // Response lifecycle must observe the same total deadline under backpressure.
    return Object.assign(executeChat(request, { ...options, controller }), { signal: controller.signal });
  };

  async function* executeChat(request, { signal: externalSignal, controller }) {
    const model = request?.model;
    if (!model || typeof model.apiModel !== "string" || !model.apiModel || !["deepseek", "mimo"].includes(model.provider)) throw invalid("invalid_model", "A resolved model descriptor is required");
    const parameters = request.parameters ?? {};
    validateCompressionLevel(request.compressionLevel ?? config.compressionLevel);
    if (typeof parameters !== "object" || Array.isArray(parameters)) throw invalid("invalid_parameters", "Parameters must be an object");
    if (["model", "messages", "tools", "stream"].some(key => Object.hasOwn(parameters, key))) throw invalid("invalid_parameters", "Parameters cannot override canonical request fields");
    if (parameters.n !== undefined && parameters.n !== 1) throw invalid("unsupported_choices", "Only one response choice is supported");
    const body = structuredClone(parameters);
    const thinking = thinkingControls(request, body);
    const timeoutMs = timerValue(thinking ? config.thinkingTimeoutMs : config.requestTimeoutMs);
    timerValue(config.queueTimeoutMs);
    if (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0) throw new RangeError("maxRetries must be a nonnegative integer");
    timerValue(config.retryBaseDelayMs);
    const base = (model.provider === "deepseek" ? config.baseUrlDeepSeek : config.baseUrlMiMo).replace(/\/+$/, "");
    const key = model.provider === "deepseek" ? config.deepseekApiKey : config.mimoApiKey;
    const keys = [config.deepseekApiKey, config.mimoApiKey];
    if (!key) throw new APIError(401, "", "Provider API key is not configured", false, "invalid_api_key");
    const scope = typeof request.sessionId === "string" && request.sessionId.trim()
      ? { sessionId: request.sessionId, provider: model.provider, endpointFingerprint: digest(base), credentialFingerprint: digest(key), model: model.id } : undefined;
    const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
    const required = thinking && hasTools ? (model.provider === "deepseek" ? true : message => !!message.tool_calls?.length) : false;
    body.model = model.apiModel;
    body.messages = restoreReasoningHistory(normalizeMessages(request.messages), { scope, store: reasoningStore, required });
    if (request.tools !== undefined) body.tools = compressToolDefinitions(request.tools, request.compressionLevel ?? config.compressionLevel);
    body.stream = request.upstreamStream !== false;
    if (body.stream) body.stream_options = { ...body.stream_options, include_usage: true };
    if (body.temperature === undefined && config.defaultTemperature !== null) body.temperature = config.defaultTemperature;
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized) > config.maxRequestBodyBytes) throw new APIError(413, "", "Request exceeds the configured byte limit", false, "request_too_large");
    const abort = () => controller.abort(abortError(externalSignal));
    externalSignal?.addEventListener("abort", abort, { once: true });
    if (externalSignal?.aborted) abort();
    const timer = setTimeout(() => controller.abort(new APIError(504, "", "Request total deadline exceeded", false, "REQUEST_TIMEOUT")), timeoutMs);
    const signal = controller.signal;
    const options = { signal, maxBytes: config.maxUpstreamResponseBytes };
    let release;
    try {
      release = await manager.acquireModel(model.id, { thinking, signal, timeoutMs: config.queueTimeoutMs });
      if (signal.aborted) throw abortError(signal);
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
      if (model.provider === "mimo") headers["api-key"] = key;
      let response;
      for (let attempt = 0; ; attempt++) {
        // Fetch failures are ambiguous POST submissions and are never replayed.
        response = await fetchImpl(base + "/chat/completions", { method: "POST", headers, body: serialized, signal });
        if (signal.aborted) { try { await response.body?.cancel(); } catch {} throw abortError(signal); }
        if (response.ok) break;
        const text = redact(await readText(response, options), keys);
        if (![429, 502, 503, 504].includes(response.status) || attempt >= config.maxRetries) {
          let message = `Upstream HTTP ${response.status}`;
          try { const data = JSON.parse(text); if (typeof data.error?.message === "string") message = data.error.message; } catch {}
          throw new APIError(response.status, text, redact(message, keys), attempt >= config.maxRetries);
        }
        await sleep(retryDelay(response, attempt, config), signal);
      }
      let message, finishReason, usage, id, created;
      if (!body.stream || response.headers.get("content-type")?.includes("application/json")) {
        let data;
        try { data = JSON.parse(await readText(response, options)); } catch (error) { if (error.status || signal.aborted) throw error; throw malformed("Upstream returned invalid JSON"); }
        if (data.error) throw malformed("Upstream returned an error");
        if (data.choices?.length !== 1 || !data.choices[0].message || typeof data.choices[0].message !== "object" || Array.isArray(data.choices[0].message)) throw malformed("Upstream must return exactly one assistant choice");
        message = structuredClone(data.choices[0].message);
        message.role ??= "assistant";
        if (message.role !== "assistant") throw malformed("Upstream returned a non-assistant response");
        if (message.content != null && typeof message.content !== "string" && !Array.isArray(message.content)) throw malformed("Upstream returned invalid assistant content");
        if (message.reasoning_content != null && typeof message.reasoning_content !== "string") throw malformed("Upstream returned invalid assistant reasoning");
        if (message.tool_calls) message.tool_calls = message.tool_calls.map(call => returnedToolCall(call, request.tools));
        finishReason = data.choices[0].finish_reason;
        usage = data.usage; id = data.id; created = data.created;
        if (typeof finishReason !== "string" || !finishReason) throw malformed("Upstream response omitted its finish reason");
        if (typeof message.content === "string") yield { type: "text", text: message.content };
        if (typeof message.reasoning_content === "string") yield { type: "thinking", text: message.reasoning_content };
        for (const [index, call] of (message.tool_calls || []).entries()) yield { type: "tool_delta", index, delta: structuredClone(call) };
      } else {
        message = { role: "assistant", content: null };
        const calls = new Map();
        let terminated = false;
        for await (const record of parseSSE(response.body, options)) {
          if (record === SSE_DONE) { terminated = true; break; }
          if (record.id !== undefined) id = record.id;
          if (record.created !== undefined) created = record.created;
          if (record.usage !== undefined) usage = record.usage;
          if (!Array.isArray(record.choices) || record.choices.length > 1) throw malformed("Upstream stream must contain one choice or usage");
          const choice = record.choices[0];
          if (!choice) continue;
          if (choice.index !== undefined && choice.index !== 0) throw malformed("Upstream returned an unsupported choice index");
          if (choice.finish_reason != null) finishReason = choice.finish_reason;
          const delta = choice.delta ?? {};
          if (typeof delta !== "object" || Array.isArray(delta) || (delta.role != null && delta.role !== "assistant")) throw malformed("Upstream returned an invalid assistant delta");
          if (delta.content !== undefined && delta.content !== null) {
            if (typeof delta.content !== "string") throw malformed("Upstream text delta must be a string");
            message.content = (message.content ?? "") + delta.content;
            yield { type: "text", text: delta.content };
          }
          if (delta.reasoning_content !== undefined) {
            if (delta.reasoning_content === null) { if (message.reasoning_content === undefined) message.reasoning_content = null; }
            else {
              if (typeof delta.reasoning_content !== "string") throw malformed("Upstream reasoning delta must be a string");
              message.reasoning_content = (message.reasoning_content ?? "") + delta.reasoning_content;
              yield { type: "thinking", text: delta.reasoning_content };
            }
          }
          for (const fragment of delta.tool_calls || []) {
            const { index, ...part } = fragment;
            if (!Number.isSafeInteger(index) || index < 0) throw malformed("Tool delta requires a nonnegative index");
            const call = calls.get(index) ?? {};
            for (const [field, value] of Object.entries(part)) {
              if (field === "function" || field === "custom") {
                call[field] ??= {};
                for (const [name, text] of Object.entries(value)) {
                  if (field === "function" && name === "name" && text === null) { delete part[field][name]; continue; }
                  if (["name", "arguments", "input"].includes(name)) {
                    if (typeof text !== "string") throw malformed("Tool fragments must be strings");
                    call[field][name] = (call[field][name] || "") + text;
                  } else call[field][name] = structuredClone(text);
                }
              } else if (field === "id") {
                if (value === null) { delete part.id; continue; }
                if (typeof value !== "string") throw malformed("Tool call ID fragments must be strings");
                call.id = (call.id || "") + value;
              } else call[field] = structuredClone(value);
            }
            calls.set(index, call);
            yield { type: "tool_delta", index, delta: part };
          }
        }
        if (!terminated || typeof finishReason !== "string" || !finishReason) throw new APIError(502, "", "Upstream stream ended without a finish reason and DONE marker", false, "truncated_upstream_stream");
        if (calls.size) message.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => {
          if (typeof call.id !== "string" || !call.id) throw malformed("Upstream streamed tool call requires a nonempty ID");
          return returnedToolCall(call, request.tools);
        });
      }
      if (signal.aborted) throw abortError(signal);
      if (typeof message.reasoning_content === "string") reasoningStore.put(scope, createReasoningHistory(body.messages).identity(message), message.reasoning_content);
      yield { type: "done", finishReason, ...(usage !== undefined ? { usage } : {}), message, ...(id !== undefined ? { id } : {}), ...(created !== undefined ? { created } : {}) };
    } catch (error) {
      if (signal.aborted) throw abortError(signal);
      if (error.status) throw error;
      throw new APIError(502, "", "Upstream request failed", false, "upstream_network_error");
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abort);
      release?.();
    }
  }
}

export const executeChat = createProviderTransport();
