// ── Stream Handler ──
// Legacy stream encoding and native delta assembly. Provider parsing and
// termination validation belong to provider-transport.js and sse-parser.js.

import "./polyfill.js";
import { normalizeToolCall } from "./tool-extractor.js";

// ── Thinking display helpers ──
const _displayReasoning = (process.env.DISPLAY_REASONING || "false").toLowerCase() === "true";
const _collapsibleReasoning = (process.env.COLLAPSIBLE_REASONING || "true").toLowerCase() !== "false";
const _THINKING_BLOCK_START = _collapsibleReasoning ? "<details>\n<summary>snet Thinking</summary>\n\n" : "<!-- snet-thinking -->\n";
const _THINKING_BLOCK_END = _collapsibleReasoning ? "\n</details>\n\n" : "\n<!-- /snet-thinking -->\n\n";

export function _foldReasoningIntoContent(reasoningText, existingContent) {
  if (!reasoningText) return existingContent || "";
  return _THINKING_BLOCK_START + reasoningText + _THINKING_BLOCK_END + (existingContent || "");
}

export function addReasoningAliases(delta, reasoningText) {
  if (!reasoningText) return delta;
  if (_displayReasoning) return delta;
  delta.reasoning = reasoningText;
  delta.reasoning_content = reasoningText;
  delta.reasoning_text = reasoningText;
  delta.thinking = reasoningText;
  return delta;
}

// ── Stream simulation (non-streaming -> SSE chunks) ──
export async function _simStream(w, base, hasTools, toolCalls, text, reasoningContent, { finishReason, usage } = {}) {
  if (reasoningContent) {
    if (_displayReasoning) {
      const folded = _foldReasoningIntoContent(reasoningContent, "");
      await w({ ...base, choices: [{ index: 0, delta: { content: folded }, finish_reason: null }] });
    } else {
      let dr = { content: "" };
      addReasoningAliases(dr, reasoningContent);
      await w({ ...base, choices: [{ index: 0, delta: dr, finish_reason: null }] });
    }
  }
  if (text) await w({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
  if (hasTools) {
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      await w({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, ...tc }] }, finish_reason: null }] });
    }
  }
  await w({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason ?? (hasTools ? "tool_calls" : "stop") }], ...(usage !== undefined ? { usage } : {}) });
}

// ── Reconstruct tool calls from stream deltas ──
export function reconstructToolCalls(deltas) {
  let fullText = "";
  let reasoningContent = null;
  const tcBuilders = new Map();

  for (const d of deltas) {
    if (d.content) fullText += d.content;
    const reasoning = d.reasoning_content ?? d.reasoning;
    if (typeof reasoning === "string") reasoningContent = (reasoningContent ?? "") + reasoning;
    if (d.tool_calls?.length) {
      for (const tc of d.tool_calls) {
        const idx = tc.index ?? 0;
        let b = tcBuilders.get(idx);
        if (!b) {
          b = { ...(tc.id !== undefined ? { id: tc.id } : {}), type: tc.type || "function", function: { name: "", arguments: "" } };
          tcBuilders.set(idx, b);
        }
        if (tc.id) b.id = tc.id;
        if (tc.type) b.type = tc.type;
        if (tc.function?.name) b.function.name += tc.function.name;
        if (tc.function?.arguments) b.function.arguments += tc.function.arguments;
      }
    }
  }

  const allToolCalls = [...tcBuilders.entries()].sort(([a], [b]) => a - b).map(([, call]) => normalizeToolCall(call));
  return { fullText, reasoningContent, allToolCalls };
}

