import { randomUUID, createHash } from "node:crypto";
import { normalizeMessages } from "./message-pipeline.js";
import { normalizeToolCall } from "./tool-extractor.js";
import { createReasoningHistory } from "./reasoning-cache.js";

export const protocolError = (status, code, message) => Object.assign(new Error(message), { status, code });
const invalid = message => protocolError(400, "invalid_request", message);
const object = value => value && typeof value === "object" && !Array.isArray(value);

function imageURL(value) {
  if (typeof value !== "string" || !value) throw invalid("Images must be base64 strings");
  if (/^data:image\/(png|jpeg|gif|webp);base64,/.test(value)) return value;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw invalid("Invalid base64 image");
  const bytes = Buffer.from(value, "base64");
  const mime = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? "png"
    : bytes[0] === 255 && bytes[1] === 216 ? "jpeg"
    : bytes.subarray(0, 3).toString() === "GIF" ? "gif"
    : bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP" ? "webp" : null;
  if (!mime) throw invalid("Unsupported image encoding; use PNG, JPEG, GIF or WebP");
  return `data:image/${mime};base64,${value}`;
}

export function normalizeRequest(body, protocol, operation, { model, sessionId } = {}) {
  if (!object(body)) throw invalid("Request must be a JSON object");
  if (body.stream !== undefined && typeof body.stream !== "boolean") throw invalid("stream must be boolean");
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(t => !object(t)))) throw invalid("tools must be an array of objects");
  const toolNames = new Set();
  for (const tool of body.tools ?? []) {
    const definition = tool.type === "function" ? tool.function : tool.type === "custom" ? tool.custom : null;
    if (!object(definition) || typeof definition.name !== "string" || !definition.name.trim() || toolNames.has(definition.name)) throw invalid("Tools require a supported type and unique nonempty name");
    if (definition.parameters !== undefined && !object(definition.parameters)) throw invalid("Tool parameters must be a JSON Schema object");
    if (protocol === "ollama" && tool.type === "custom") throw protocolError(501, "unsupported_tool_type", "Native Ollama supports function tools only");
    toolNames.add(definition.name);
  }
  const explicitSession = body.session_id ?? body.sessionId ?? sessionId;
  if (explicitSession !== undefined && (typeof explicitSession !== "string" || !explicitSession.trim() || explicitSession.length > 256)) throw invalid("session_id must be a nonempty string of at most 256 characters");
  const parameters = {};
  let think = body.think;
  let messages;
  if (operation === "chat") {
    if (!Array.isArray(body.messages) || body.messages.length === 0) throw invalid("messages must be a nonempty array");
    messages = structuredClone(body.messages);
  }
  else {
    if (typeof body.prompt !== "string") throw invalid("prompt must be a string");
    if (body.suffix !== undefined) throw protocolError(501, "unsupported_operation", "Fill-in-the-middle suffix is not supported");
    if (body.echo !== undefined || body.best_of !== undefined || body.logprobs !== undefined) throw protocolError(501, "unsupported_operation", "echo, best_of and logprobs are not supported by chat-backed completions");
    if (body.context !== undefined || body.template !== undefined || body.raw === true) throw protocolError(501, "unsupported_operation", "Local model templates, token contexts and raw generation are not supported");
    messages = [];
    if (body.system !== undefined) {
      if (typeof body.system !== "string") throw invalid("system must be a string");
      messages.push({ role: "system", content: body.system });
    }
    messages.push({ role: "user", content: body.prompt, ...(body.images !== undefined ? { images: body.images } : {}) });
  }
  if (protocol === "ollama") {
    if (typeof think === "string" && ["enabled", "disabled", "off"].includes(think)) throw invalid("Native think requires a boolean or a model-declared effort level");
    if (body.options !== undefined && !object(body.options)) throw invalid("options must be an object");
    const mappings = { num_predict: "max_tokens", temperature: "temperature", top_p: "top_p", stop: "stop", seed: "seed", frequency_penalty: "frequency_penalty", presence_penalty: "presence_penalty" };
    for (const [key, value] of Object.entries(body.options ?? {})) {
      if (!Object.hasOwn(mappings, key)) throw protocolError(501, "unsupported_option", `Unsupported cloud generation option: ${key}`);
      parameters[mappings[key]] = value;
    }
    if (body.format !== undefined && body.format !== "") {
      if (body.format === "json") parameters.response_format = { type: "json_object" };
      else if (object(body.format)) parameters.response_format = { type: "json_schema", json_schema: { name: "response", schema: structuredClone(body.format) } };
      else throw invalid("format must be json or a JSON Schema object");
    }
    if (Array.isArray(messages)) for (const message of messages) {
      if (!object(message) || message.images === undefined) continue;
      if (!Array.isArray(message.images)) throw invalid("images must be an array");
      if (message.images.length) {
        if (model.capabilities?.vision === false) throw invalid("This model does not support image input");
        const parts = Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content ?? "" }];
        message.content = [...parts, ...message.images.map(value => ({ type: "image_url", image_url: { url: imageURL(value) } }))];
      }
      delete message.images;
    }
  } else {
    const boundary = new Set(["model", "messages", "tools", "stream", "session_id", "sessionId", "think", "prompt", "system", "suffix"]);
    for (const [key, value] of Object.entries(body)) if (!boundary.has(key)) parameters[key] = structuredClone(value);
    if (parameters.reasoning !== undefined) {
      if (!object(parameters.reasoning) || Object.keys(parameters.reasoning).some(key => key !== "effort") || typeof parameters.reasoning.effort !== "string") throw invalid("reasoning requires an effort string");
      if (parameters.reasoning_effort !== undefined && parameters.reasoning_effort !== parameters.reasoning.effort) throw invalid("Conflicting thinking effort controls");
      parameters.reasoning_effort = parameters.reasoning.effort;
      delete parameters.reasoning;
    }
    const levels = model.thinking.values;
    // Only an actual enabled/disabled toggle pair supports compatibility aliases.
    // API effort lists (including disable-only none) retain their exact limits.
    const binary = model.capabilities.thinking === true && levels?.length === 2 && levels.includes("enabled") && levels.includes("disabled");
    if (binary && parameters.reasoning_effort !== undefined) {
      if (!["none", "minimal", "low", "medium", "high", "xhigh", "ultra", "max"].includes(parameters.reasoning_effort)) throw invalid("Unsupported thinking effort");
      const enabled = parameters.reasoning_effort !== "none";
      if (think !== undefined && think !== null && think !== enabled) throw invalid("Conflicting thinking controls");
      think = enabled;
      delete parameters.reasoning_effort;
    }
  }
  if (model.provider === "mimo" && parameters.max_tokens !== undefined) {
    if (parameters.max_completion_tokens !== undefined && parameters.max_completion_tokens !== parameters.max_tokens) throw invalid("Conflicting output token limits");
    parameters.max_completion_tokens = parameters.max_tokens;
    delete parameters.max_tokens;
  }
  if (body.tools?.length && model.capabilities?.tools === false) throw invalid("This model does not support tools");
  return { model, messages: normalizeMessages(messages, { protocol }), parameters,
    ...(body.tools !== undefined ? { tools: structuredClone(body.tools) } : {}),
    ...(think !== undefined ? { think } : {}),
    ...(explicitSession !== undefined ? { sessionId: explicitSession } : {}) };
}

export function nativeAssistant(message) {
  const { reasoning_content, ...result } = structuredClone(message);
  result.content ??= "";
  if (typeof reasoning_content === "string") result.thinking = reasoning_content;
  else if (reasoning_content === null) result.reasoning_content = null;
  if (result.tool_calls) result.tool_calls = result.tool_calls.map(call => {
    if (call.type !== "function") throw protocolError(502, "unsupported_tool_type", "Native Ollama cannot represent this tool call type");
    return { ...call, function: { ...call.function, arguments: JSON.parse(call.function.arguments) } };
  });
  return result;
}

// Cache exactly what the native client can echo, after the same normalization
// used by the next incoming request. Never add an assistant-only fallback.
export function cacheNativeReasoning(request, message, config, store) {
  if (!request.sessionId || typeof message.reasoning_content !== "string") return;
  const emitted = nativeAssistant(message);
  const canonical = { ...emitted, reasoning_content: emitted.thinking };
  delete canonical.thinking;
  if (canonical.tool_calls) canonical.tool_calls = canonical.tool_calls.map(call => normalizeToolCall(call));
  const base = request.model.provider === "deepseek" ? config.baseUrlDeepSeek : config.baseUrlMiMo;
  const key = request.model.provider === "deepseek" ? config.deepseekApiKey : config.mimoApiKey;
  const digest = text => createHash("sha256").update(text).digest("hex");
  const scope = { sessionId: request.sessionId, provider: request.model.provider, model: request.model.id,
    endpointFingerprint: digest(base.replace(/\/+$/, "")), credentialFingerprint: digest(key) };
  store.put(scope, createReasoningHistory(request.messages).identity(canonical), message.reasoning_content);
}

export function errorBody(error, protocol = "openai") {
  const message = error.status ? error.message : "Internal server error";
  return protocol === "ollama" ? { error: message, code: error.code ?? "server_error" }
    : { error: { message, type: error.status >= 500 ? "server_error" : "invalid_request_error", code: error.code ?? "server_error" } };
}

// Pull one upstream event per downstream demand. An independent abort listener
// returns the iterator even while no pull is pending (downstream backpressure).
export async function encodeEvents(events, { protocol, stream, operation, signal, model,
  onDone = () => {}, onFinish = () => {}, onCancel = () => {} } = {}) {
  signal = events.signal ? AbortSignal.any([events.signal, ...(signal ? [signal] : [])]) : signal;
  const iterator = events[Symbol.asyncIterator]();
  let bodyController, bodyClosed = false;
  let finalized = false, terminal = false;
  const finalize = () => { if (!finalized) { finalized = true; signal?.removeEventListener("abort", abort); onFinish(); } };
  let closing;
  const close = () => closing ??= (async () => { try { await iterator.return?.(); } finally { finalize(); } })();
  const finishBody = error => {
    if (!bodyController || bodyClosed) return;
    bodyClosed = true;
    if (error && (!signal?.aborted || error.code === "REQUEST_TIMEOUT")) bodyController.enqueue(encoder.encode(record(errorBody(error, protocol))));
    bodyController.close();
  };
  const abort = () => { onCancel(); void close().then(() => finishBody(signal.reason)).catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  const id = "chatcmpl-" + randomUUID(), created = Math.floor(Date.now() / 1000);
  const nativeBase = { model, created_at: new Date().toISOString() };
  const base = { id, object: operation === "completion" ? "text_completion" : "chat.completion.chunk", created, model };
  const counts = event => event.usage === undefined ? {} : {
    ...(event.usage.prompt_tokens !== undefined ? { prompt_eval_count: event.usage.prompt_tokens } : {}),
    ...(event.usage.completion_tokens !== undefined ? { eval_count: event.usage.completion_tokens } : {}) };
  async function next() {
    if (signal?.aborted) throw signal.reason?.code === "REQUEST_TIMEOUT" ? signal.reason : protocolError(499, "REQUEST_ABORTED", "Request aborted");
    const item = await iterator.next();
    if (item.done && !terminal) throw protocolError(502, "truncated_upstream_stream", "Upstream ended without a completion");
    if (item.value?.type === "done") { terminal = true; await onDone(item.value.message, item.value); await close(); }
    return item;
  }
  let first;
  try {
    first = await next(); // No success headers before upstream validation/fetch.
    if (!stream) {
      let event = first.value;
      while (event.type !== "done") event = (await next()).value;
      if (protocol === "ollama") {
        const message = nativeAssistant(event.message);
        return Response.json({ ...nativeBase, ...(operation === "chat" ? { message } : { response: message.content, ...(message.thinking !== undefined ? { thinking: message.thinking } : {}) }), done: true, done_reason: event.finishReason, ...counts(event) });
      }
      return Response.json({ ...base, id: event.id ?? id, created: event.created ?? created,
        object: operation === "completion" ? "text_completion" : "chat.completion",
        choices: [{ index: 0, ...(operation === "completion" ? { text: event.message.content ?? "", logprobs: null } : { message: event.message }), finish_reason: event.finishReason }],
        ...(event.usage !== undefined ? { usage: event.usage } : {}) });
    }
  } catch (error) { await close(); throw error; }
  const encoder = new TextEncoder();
  const record = data => protocol === "ollama" ? JSON.stringify(data) + "\n" : `data: ${JSON.stringify(data)}\n\n`;
  function encode(event) {
    if (protocol === "ollama") {
      if (event.type === "tool_delta") return ""; // Native arguments are objects; emit each complete call exactly once at done.
      const message = { role: "assistant", content: event.type === "text" ? event.text : "" };
      if (event.type === "thinking") message.thinking = event.text;
      if (event.type === "done") {
        const completed = nativeAssistant(event.message);
        const { content, thinking, ...rest } = completed;
        Object.assign(message, rest);
      }
      return record({ ...nativeBase, ...(operation === "chat" ? { message } : { response: message.content, ...(message.thinking !== undefined ? { thinking: message.thinking } : {}) }),
        done: event.type === "done", ...(event.type === "done" ? { done_reason: event.finishReason, ...counts(event) } : {}) });
    }
    const delta = event.type === "text" ? { content: event.text } : event.type === "thinking" ? { reasoning_content: event.text }
      : event.type === "tool_delta" ? { tool_calls: [{ index: event.index, ...event.delta }] } : {};
    return record({ ...base, choices: [{ index: 0,
      ...(operation === "completion" ? { text: event.type === "text" ? event.text : "", logprobs: null } : { delta }),
      finish_reason: event.type === "done" ? event.finishReason : null }],
      ...(event.type === "done" && event.usage !== undefined ? { usage: event.usage } : {}) }) + (event.type === "done" ? "data: [DONE]\n\n" : "");
  }
  const body = new ReadableStream({
    start(controller) { bodyController = controller; if (signal?.aborted) abort(); },
    async pull(controller) {
      try {
        let item = first; first = null;
        while (true) {
          item ??= await next();
          if (bodyClosed) return;
          const text = encode(item.value);
          if (text) controller.enqueue(encoder.encode(text));
          if (item.value.type === "done") { finishBody(); break; }
          if (text) break;
          item = null;
        }
      } catch (error) {
        await close();
        finishBody(error);
      }
    },
    async cancel() { bodyClosed = true; onCancel(); await close(); },
  }, { highWaterMark: 0 });
  return new Response(body, { headers: { "content-type": protocol === "ollama" ? "application/x-ndjson" : "text/event-stream", "cache-control": "no-cache" } });
}
