import { config } from "./polyfill.js";
import { modelRegistry } from "./model-registry.js";
import { normalizeMessages } from "./message-pipeline.js";
import { executeChat, APIError } from "./provider-transport.js";

// Temporary adapters for the old server; all inference uses the same transport.
const SEP_DEEPSEEK = "(deepseek)", SEP_MIMO = "(mimo)";
export function isSeparator(id) {
  return [SEP_DEEPSEEK, SEP_MIMO, "== deepseek ==", "== mimo =="].includes((id || "").trim().toLowerCase());
}
export const fetchWithAgent = (url, init) => fetch(url, init);
export const sanitizeMessagesForProvider = messages => structuredClone(messages);
let _bgFetch = null;
export async function initModels() { _bgFetch = modelRegistry.list(); return _bgFetch; }
export function bgFetchDone() { return _bgFetch; }
export function getModels() { return modelRegistry.list(); }
export function refreshModels() { return modelRegistry.refresh(); }
export function resolveModel(id) { return modelRegistry.resolve(id); }
export function isKnownModel(id) { return modelRegistry.resolve(id) !== null; }
export function isDeepSeekModel(id) { return modelRegistry.resolve(id)?.provider === "deepseek"; }
export function isMiMoModel(id) { return modelRegistry.resolve(id)?.provider === "mimo"; }
export function getThinkingModes(id) { return modelRegistry.resolve(id)?.thinking.values ?? []; }
export function parseThinkingMode(model) { return { model, thinking: null }; }
export function resolveModelMetadata(id) {
  const descriptor = modelRegistry.resolve(id);
  return {
    descriptor, context_length: descriptor?.contextLength ?? null,
    max_output_tokens: descriptor?.maxOutputTokens ?? null,
    capabilities: descriptor ? Object.entries(descriptor.capabilities).filter(([, supported]) => supported === true).map(([name]) => name) : [],
    family: descriptor?.name ?? "", parameter_size: "", quantization_level: "", size: 0, size_vram: 0,
  };
}

export async function* chatCompletion(req) {
  if (!req.model) throw new APIError(400, "", "An explicit model is required", false, "missing_model");
  const model = resolveModel(req.model);
  if (!model) throw new APIError(404, "", "Model was not found in the official catalog", false, "model_not_found");
  const parameters = { ...req.parameters };
  for (const name of ["temperature", "top_p", "seed", "stop", "max_tokens", "max_completion_tokens", "reasoning_effort", "thinking", "tool_choice", "parallel_tool_calls", "response_format", "presence_penalty", "frequency_penalty", "chat_template_kwargs", "thinking_token_budget"]) {
    if (req[name] !== undefined) parameters[name] = req[name];
    else if (req.options?.[name] !== undefined) parameters[name] = req.options[name];
  }
  if (req.options?.num_predict !== undefined) parameters[model.provider === "mimo" ? "max_completion_tokens" : "max_tokens"] ??= req.options.num_predict;
  if (req.format === "json") parameters.response_format ??= { type: "json_object" };
  const created = new Date().toISOString();
  const canonical = { model, messages: normalizeMessages(req.messages, { protocol: "ollama" }), tools: req.tools,
    parameters, think: req.think ?? req.thinkingTag, sessionId: req.sessionId, upstreamStream: req.stream !== false };
  for await (const event of executeChat(canonical, { signal: req.signal })) {
    if (req.stream === false && event.type !== "done") continue;
    let message;
    if (event.type === "text") message = { role: "assistant", content: event.text };
    else if (event.type === "thinking") message = { role: "assistant", reasoning_content: event.text };
    else if (event.type === "tool_delta") message = { role: "assistant", tool_calls: [{ index: event.index, ...event.delta }] };
    else message = req.stream === false ? event.message : { role: "assistant", content: "" };
    yield { model: req.model, created_at: created, message, done: event.type === "done",
      ...(event.type === "done" ? { done_reason: event.finishReason, usage: event.usage } : {}) };
  }
}
export { config, APIError, SEP_DEEPSEEK, SEP_MIMO };
