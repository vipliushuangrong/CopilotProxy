import { normalizeToolCall } from "./tool-extractor.js";

const roles = new Set(["system", "developer", "user", "assistant", "tool"]);
function error(code, message) { return Object.assign(new Error(message), { code, status: 400 }); }
const historyError = message => error("invalid_tool_history", message);

// Validate a complete request history in one pass. No orphan repair or removal.
export function normalizeMessages(messages, { protocol = "openai", tools, sessionId } = {}) {
  if (!Array.isArray(messages)) throw error("invalid_messages", "Messages must be an array");
  if (!["openai", "ollama"].includes(protocol)) throw error("invalid_protocol", "Unknown message protocol");
  const result = structuredClone(messages);
  const reserved = new Set(messages.flatMap(m => (Array.isArray(m?.tool_calls) ? m.tool_calls : []).map(c => c?.id).filter(Boolean)));
  const used = new Set();
  let pending = [];
  for (let i = 0; i < result.length; i++) {
    const message = result[i];
    if (!message || !roles.has(message.role) ||
        (message.content != null && typeof message.content !== "string" && !Array.isArray(message.content))) {
      throw error("invalid_messages", "Invalid message role or content at index " + i);
    }
    if (Array.isArray(message.content) && message.content.some(part =>
      !part || typeof part !== "object" || Array.isArray(part) || typeof part.type !== "string" || !part.type)) {
      throw error("invalid_messages", "Content parts require an object with a type at index " + i);
    }
    for (const field of ["reasoning_content", "thinking"]) {
      if (field === "reasoning_content" && message[field] === null) continue;
      if (message[field] !== undefined && typeof message[field] !== "string") throw error("invalid_messages", field + " must be a string");
    }
    if (protocol === "ollama" && message.thinking !== undefined) {
      if (message.reasoning_content !== undefined && message.reasoning_content !== message.thinking) {
        throw error("invalid_messages", "Conflicting native reasoning fields");
      }
      message.reasoning_content = message.thinking;
      delete message.thinking;
    }
    if (pending.length && message.role !== "tool") throw historyError("Tool calls must be answered before another conversation turn");
    if (message.role === "tool") {
      let matches = pending;
      if (message.tool_call_id !== undefined) {
        if (typeof message.tool_call_id !== "string" || !message.tool_call_id) throw historyError("Tool result ID must be nonempty");
        matches = pending.filter(c => c.id === message.tool_call_id);
      } else {
        if (protocol !== "ollama") throw historyError("Tool result requires tool_call_id");
        if (message.tool_name !== undefined) {
          if (typeof message.tool_name !== "string" || !message.tool_name) throw historyError("Invalid native tool name");
          matches = pending.filter(c => c.function?.name === message.tool_name || c.custom?.name === message.tool_name);
        }
      }
      if (matches.length > 1) throw error("ambiguous_tool_result", "Tool result cannot identify one parallel call; supply tool_call_id");
      if (matches.length !== 1) throw historyError("Tool result has no matching outstanding call");
      const matched = matches[0];
      if (message.tool_name && message.tool_name !== (matched.function?.name || matched.custom?.name)) throw historyError("Tool result name conflicts with ID");
      message.tool_call_id = matched.id;
      if (protocol === "ollama") delete message.tool_name;
      pending = pending.filter(c => c !== matched);
    }
    if (message.tool_calls !== undefined) {
      if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) throw error("invalid_messages", "Only assistant messages may contain an array of tool calls");
      // Historical calls may use tools no longer present in the current request.
      message.tool_calls = message.tool_calls.map((call, index) => {
        const normalized = normalizeToolCall(call);
        if (normalized.id === undefined) {
          if (protocol !== "ollama") throw historyError("Assistant tool call requires an ID");
          let id = "ollama_" + i + "_" + index;
          while (reserved.has(id) || used.has(id)) id += "_";
          normalized.id = id;
        }
        if (used.has(normalized.id)) throw historyError("Duplicate tool call ID");
        used.add(normalized.id);
        return normalized;
      });
      pending = [...message.tool_calls];
    }
  }
  if (pending.length) throw historyError("History ends with unanswered tool calls");
  return result;
}

// Legacy caller names remain validation-only until unified chat migration.
export function _stripAllToolCalls(messages) { return normalizeMessages(messages); }
export function _stripOrphanedToolCalls(messages) { return { messages: normalizeMessages(messages), stripped: 0 }; }
export function _toolNames(messages) {
  return [...new Set((messages || []).flatMap(m => (m.tool_calls || []).map(c => c.function?.name || c.custom?.name)).filter(Boolean))].join(", ") || "(none)";
}
export function checkOrphanToolMessage(messages, message) {
  // A prefix may still have other outstanding parallel results.
  let index = messages.length - 1;
  while (index >= 0 && messages[index].role === "tool") index--;
  const calls = messages[index]?.role === "assistant" ? messages[index].tool_calls || [] : [];
  if (!message.tool_call_id || !calls.some(c => c.id === message.tool_call_id) ||
      messages.slice(index + 1).some(m => m.tool_call_id === message.tool_call_id)) {
    throw historyError("Tool result requires one matching outstanding call");
  }
  return { drop: false };
}
