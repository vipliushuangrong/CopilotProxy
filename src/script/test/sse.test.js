import test from "node:test";
import assert from "node:assert/strict";
import { reconstructToolCalls, _simStream } from "../src/stream-handler.js";
import { reqLog, setPlainMode, debug, error } from "../src/logger.js";
import { config } from "../src/polyfill.js";

const load = () => import("../src/sse-parser.js");
const collect = async iterable => { const values = []; for await (const value of iterable) values.push(value); return values; };
function bytes(text, chunkSize = 1) {
  const data = new TextEncoder().encode(text);
  return new ReadableStream({ start(controller) { for (let i = 0; i < data.length; i += chunkSize) controller.enqueue(data.slice(i, i + chunkSize)); controller.close(); } });
}

test("SSE preserves split UTF-8, CRLF, multi-data JSON, comments and the final unterminated record", async () => {
  const { parseSSE } = await load();
  const text = ': ping\r\ndata: {"text":\r\ndata: "你好🙂"}\r\n\r\ndata: {"tail":true}';
  assert.deepEqual(await collect(parseSSE(bytes(text))), [{ text: "你好🙂" }, { tail: true }]);
});

test("SSE exposes the DONE sentinel and never swallows upstream errors or malformed data", async () => {
  const { parseSSE, SSE_DONE } = await load();
  assert.equal(typeof SSE_DONE, "symbol");
  for (const ending of ["", "\n\n", "\r\n\r\n"]) {
    const values = await collect(parseSSE(bytes('data: [DONE]' + ending)));
    assert.equal(values.length, 1);
    assert.equal(values[0], SSE_DONE);
  }
  const ordinaryJSON = (await collect(parseSSE(bytes('data: {"done":true}\n\n'))))[0];
  assert.deepEqual(ordinaryJSON, { done: true });
  assert.notEqual(ordinaryJSON, SSE_DONE);
  for (const text of ['data: {"error":{"message":"private provider error"}}\n\n', 'event: error\ndata: {"message":"failed"}\n\n', 'event: error\ndata:\n\n', 'data: {broken}\n\n']) {
    await assert.rejects(collect(parseSSE(bytes(text))), e => e.status === 502);
  }
});

test("SSE enforces a byte bound while reading and cancels and unlocks its reader", async () => {
  const { parseSSE } = await load();
  let cancelled = false;
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: ' + 'x'.repeat(100))); }, cancel() { cancelled = true; } });
  await assert.rejects(collect(parseSSE(stream, { maxBytes: 20 })), e => e.code === "upstream_response_too_large");
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test("SSE abort wakes a pending read and consumer return cancels the reader", async () => {
  const { parseSSE } = await load();
  for (const abort of [true, false]) {
    let cancelled = false;
    const stream = new ReadableStream({ start(c) { if (!abort) c.enqueue(new TextEncoder().encode('data: {"first":true}\n\n')); }, cancel() { cancelled = true; } });
    const controller = new AbortController();
    const iterator = parseSSE(stream, { signal: controller.signal });
    const pending = iterator.next();
    if (abort) { controller.abort(); await assert.rejects(pending); }
    else { assert.equal((await pending).value.first, true); await iterator.return(); }
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  }
});

test("legacy assembly concatenates reasoning and names, and simulation preserves text with tools and usage", async () => {
  const result = reconstructToolCalls([
    { content: "Explanation", reasoning_content: "first", tool_calls: [{ index: 0, id: "original", function: { name: "read_", arguments: '{"x":' } }] },
    { reasoning_content: "second", tool_calls: [{ index: 0, function: { name: "file", arguments: '1}' } }] },
  ]);
  assert.equal(result.reasoningContent, "firstsecond");
  assert.equal(result.allToolCalls[0].function.name, "read_file");
  const chunks = [];
  await _simStream(async chunk => chunks.push(chunk), {}, true, result.allToolCalls, result.fullText, result.reasoningContent, { finishReason: "length", usage: { total_tokens: 7 } });
  assert.equal(chunks.map(c => c.choices[0].delta.content || "").join(""), "Explanation");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "length");
  assert.deepEqual(chunks.at(-1).usage, { total_tokens: 7 });
});

test("request logging completes outside TTY, defaults to metadata and redacts configured keys even in DEBUG", () => {
  const writes = [];
  const oldOut = process.stdout.write, oldErr = process.stderr.write;
  const oldDebug = process.env.DEBUG, oldKey = config.deepseekApiKey;
  process.stdout.write = process.stderr.write = value => { writes.push(String(value)); return true; };
  try {
    delete process.env.DEBUG;
    setPlainMode(false);
    assert.doesNotThrow(() => reqLog({ provider: "test", model: "test", preview: "PRIVATE_BODY" })(1));
    assert.equal(writes.join("").includes("PRIVATE_BODY"), false);
    process.env.DEBUG = "true";
    config.deepseekApiKey = "fixture-secret-123";
    reqLog({ provider: "test", model: "fixture-secret-123", preview: "fixture-secret-123" })(1, { prompt_tokens: "fixture-secret-123", completion_tokens: 1 });
    debug("upstream fixture-secret-123");
    error("upstream fixture-secret-123");
    assert.equal(writes.join("").includes("fixture-secret-123"), false);
  } finally {
    process.stdout.write = oldOut; process.stderr.write = oldErr;
    if (oldDebug === undefined) delete process.env.DEBUG; else process.env.DEBUG = oldDebug;
    config.deepseekApiKey = oldKey;
  }
});
