import { createReasoningHistory } from "./reasoning-cache.js";

// Native reasoning is authoritative. A cache lookup requires an explicit scope
// and exact preceding history plus assistant identity. No bare-message fallback.
// required may be a provider policy predicate.
export function restoreReasoningHistory(messages, { scope, store, required = false } = {}) {
  const history = createReasoningHistory();
  return messages.map((original, index) => {
    const identity = history.identity(original);
    history.append(original);
    const message = structuredClone(original);
    if (message.role !== "assistant") return message;
    if (typeof message.reasoning_content === "string") return message;
    if (typeof message.thinking === "string") {
      message.reasoning_content = message.thinking;
      return message;
    }
    const text = store?.get(scope, identity);
    if (typeof text === "string") message.reasoning_content = text;
    else if (typeof required === "function" ? required(message, index) : required) {
      throw Object.assign(new Error("Required assistant reasoning history is missing at message " + index +
        "; resend native reasoning_content/thinking for this conversation"), {
        code: "missing_reasoning_history", status: 400,
      });
    }
    return message;
  });
}

// Legacy markers exposed reasoning in visible content and were not scoped.
// Preserve content verbatim; do not decode comments or inject private text.
export function embedReasoning(content) { return content; }
export function extractReplayedReasoning(messages) {
  return { messages: structuredClone(messages), reasoning: null };
}
