import { config } from "./polyfill.js";

function upstreamError(code, message) { return Object.assign(new Error(message), { code, status: 502 }); }
export function abortError(signal) {
  if (signal?.reason?.code === "REQUEST_TIMEOUT") return signal.reason;
  return Object.assign(new Error("Request aborted"), { name: "AbortError", code: "REQUEST_ABORTED", status: 499 });
}

// A single reader owner enforces the byte bound and wakes pending reads on abort.
export async function* readUpstreamBytes(body, { signal, maxBytes = config.maxUpstreamResponseBytes } = {}) {
  if (!body?.getReader) throw upstreamError("invalid_upstream_response", "Upstream response has no body");
  const reader = body.getReader();
  let ended = false;
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  let bytes = 0;
  try {
    if (signal?.aborted) throw abortError(signal);
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw abortError(signal);
      if (done) { ended = true; return; }
      bytes += value.byteLength;
      if (bytes > maxBytes) throw upstreamError("upstream_response_too_large", "Upstream response exceeds the configured byte limit");
      yield value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!ended) { try { await reader.cancel(); } catch {} }
    reader.releaseLock();
  }
}

// JSON data cannot impersonate this literal protocol marker.
export const SSE_DONE = Symbol("SSE_DONE");

/** Parsed JSON data records, or SSE_DONE for the literal OpenAI [DONE] marker. */
export async function* parseSSE(body, options = {}) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", data = [], event = "";
  function record() {
    const payload = data.join("\n");
    const type = event;
    data = []; event = "";
    if (type === "error") throw upstreamError("upstream_error", "Upstream stream returned an error");
    if (!payload) return;
    if (payload === "[DONE]") return SSE_DONE;
    let value;
    try { value = JSON.parse(payload); } catch { throw upstreamError("invalid_upstream_sse", "Upstream stream returned invalid JSON"); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw upstreamError("invalid_upstream_sse", "Upstream stream returned an invalid record");
    if (value.error) throw upstreamError("upstream_error", "Upstream stream returned an error");
    return value;
  }
  function line(text) {
    if (!text) return record();
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
  }
  try {
    for await (const bytes of readUpstreamBytes(body, options)) {
      buffer += decoder.decode(bytes, { stream: true });
      while (true) {
        const index = buffer.search(/[\r\n]/);
        if (index < 0 || (buffer[index] === "\r" && index === buffer.length - 1)) break;
        const value = line(buffer.slice(0, index));
        buffer = buffer.slice(index + (buffer.slice(index, index + 2) === "\r\n" ? 2 : 1));
        if (value !== undefined) yield value;
      }
    }
    buffer += decoder.decode();
    // A complete final data record need not end with a blank line.
    const tail = buffer.split(/\r\n|\r|\n/);
    for (const text of tail) { const value = line(text); if (value !== undefined) yield value; }
    const value = record();
    if (value !== undefined) yield value;
  } catch (error) {
    if (options.signal?.aborted) throw abortError(options.signal);
    if (error.status) throw error;
    throw upstreamError("upstream_stream_error", "Upstream stream failed while reading");
  }
}
