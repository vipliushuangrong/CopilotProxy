import test from "node:test";
import assert from "node:assert/strict";
import { ConcurrencyQueue } from "../src/concurrency.js";
import { createReasoningStore } from "../src/reasoning-cache.js";
import { mimoNullableSSE, mimoNullableJSON, mimoNullableToolSSE } from "./fixtures/mimo-nullable.js";

const collect = async iterable => { const values = []; for await (const value of iterable) values.push(value); return values; };
const descriptor = Object.freeze({ id: "ds/opaque:official", apiModel: "opaque:official", provider: "deepseek", thinking: { values: ["low", "high", "max"], default: null }, capabilities: { thinking: null, tools: null } });
const request = extra => ({ model: descriptor, messages: [{ role: "user", content: "question" }], ...extra });
const json = (message = { role: "assistant", content: "ok" }, extra = {}) => Response.json({ id: "upstream-id", created: 123, choices: [{ message, finish_reason: "length" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }, ...extra });
const chunk = (delta, finish_reason = null) => ({ choices: [{ delta, finish_reason }] });
const sse = records => new Response(records.map(value => 'data: ' + (typeof value === "string" ? value : JSON.stringify(value))).join("\n\n"), { headers: { "Content-Type": "text/event-stream" } });
async function setup(fetchImpl, overrides = {}) {
  const { createProviderTransport } = await import("../src/provider-transport.js");
  const config = { baseUrlDeepSeek: "https://provider.test", baseUrlMiMo: "https://mimo.test/v1", deepseekApiKey: "fixture-key", mimoApiKey: "fixture-mimo", maxRequestBodyBytes: 1000000, maxUpstreamResponseBytes: 1000000, requestTimeoutMs: 1000, thinkingTimeoutMs: 1000, queueTimeoutMs: 1000, maxRetries: 0, retryBaseDelayMs: 1, compressionLevel: "off", defaultTemperature: null, ...overrides };
  const queue = new ConcurrencyQueue(1, "test", { maxQueueSize: 10, timeoutMs: 1000 });
  const classifications = [];
  let releases = 0;
  const manager = { async acquireModel(model, opts) { classifications.push(opts.thinking); const release = await queue.acquire(0, opts); return () => { releases++; release(); }; } };
  return { execute: createProviderTransport({ config, fetchImpl, manager, reasoningStore: overrides.reasoningStore ?? createReasoningStore() }), config, queue, classifications, get releases() { return releases; } };
}

test("transport preserves complete native history, large tool result, schema, arguments and explicit parameters", async () => {
  let captured, url;
  const h = await setup(async (u, init) => { url = u; captured = JSON.parse(init.body); return json(); });
  const call = { id: "original", type: "function", function: { name: "tool", arguments: '{ "optional":false,"extra":0 }' } };
  const messages = [{ role: "system", content: "Keep exactly" }, { role: "user", content: "question" }, { role: "assistant", content: "explanation", reasoning_content: "full reasoning", tool_calls: [call] }, { role: "tool", tool_call_id: "original", content: "X".repeat(262144) }];
  const tools = [{ type: "function", function: { name: "tool", strict: true, parameters: { type: "object", properties: { optional: { anyOf: [{ const: false }, { type: "string" }] } }, additionalProperties: false } } }];
  const parameters = { max_tokens: 128, max_completion_tokens: 129, temperature: 0, top_p: 0.2, stop: ["STOP"], presence_penalty: 0.3, frequency_penalty: 0.4, tool_choice: "required", parallel_tool_calls: false, response_format: { type: "json_schema", json_schema: { name: "answer", strict: true, schema: { type: "object", additionalProperties: false } } } };
  const events = await collect(h.execute(request({ messages, tools, parameters, think: "max", upstreamStream: false })));
  assert.equal(url, "https://provider.test/chat/completions");
  assert.equal(captured.model, "opaque:official");
  assert.deepEqual(captured.messages, messages);
  assert.deepEqual(captured.tools, tools);
  for (const [name, value] of Object.entries(parameters)) assert.deepEqual(captured[name], value);
  assert.equal(captured.reasoning_effort, "max");
  assert.equal(events.at(-1).finishReason, "length");
  assert.equal(h.queue.running, 0);
});

test("thinking controls use exact official values, explicit false/none and provider defaults without ID heuristics", async () => {
  for (const [extra, expected, thinking] of [
    [{ think: false }, { thinking: { type: "disabled" } }, false],
    [{ think: null }, {}, false],
    [{}, {}, false],
    [{ think: "max" }, { thinking: { type: "enabled" }, reasoning_effort: "max" }, true],
    [{ parameters: { reasoning_effort: "none" } }, { thinking: { type: "disabled" }, reasoning_effort: "none" }, false],
    [{ parameters: { reasoning_effort: "max" } }, { thinking: { type: "enabled" }, reasoning_effort: "max" }, true],
    [{ model: { ...descriptor, thinking: { values: ["high"], default: "high" } } }, {}, true],
  ]) {
    let body;
    const h = await setup(async (u, init) => { body = JSON.parse(init.body); return json(); });
    await collect(h.execute(request(extra)));
    assert.deepEqual(Object.fromEntries(Object.entries(body).filter(([key]) => ["thinking", "reasoning_effort"].includes(key))), expected);
    assert.deepEqual(h.classifications, [thinking]);
  }
});

test("MiMo uses its exact configured endpoint/key and does not invent effort or default controls", async () => {
  let captured;
  const h = await setup(async (url, init) => { captured = { url, ...init, body: JSON.parse(init.body) }; return json(); });
  await collect(h.execute(request({ model: { ...descriptor, id: "mimo/future", apiModel: "Future-V9", provider: "mimo" }, think: true })));
  assert.equal(captured.url, "https://mimo.test/v1/chat/completions");
  assert.equal(captured.headers.Authorization, "Bearer fixture-mimo");
  assert.equal(captured.body.model, "Future-V9");
  assert.deepEqual(captured.body.thinking, { type: "enabled" });
  assert.equal(captured.body.reasoning_effort, undefined);
});

test("authentic MiMo nullable SSE role replay preserves text, null reasoning, real usage and finish across byte splits", async () => {
  for (const size of [1, 17]) {
    const bytes = new TextEncoder().encode(mimoNullableSSE);
    const h = await setup(async () => new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.slice(i, i + size));
      controller.close();
    } }), { headers: { "content-type": "text/event-stream" } }));
    const events = await collect(h.execute(request({ model: { ...descriptor, id: "mimo/fixture", apiModel: "fixture", provider: "mimo" }, think: false })));
    assert.equal(events.filter(event => event.type === "text").map(event => event.text).join(""), "OK");
    assert.equal(events.filter(event => ["thinking", "tool_delta"].includes(event.type)).length, 0);
    const done = events.at(-1);
    assert.equal(done.type, "done");
    assert.equal(done.finishReason, "stop");
    assert.deepEqual(done.message, { role: "assistant", content: "OK", reasoning_content: null });
    assert.deepEqual(done.usage, { completion_tokens: 2, prompt_tokens: 13, total_tokens: 15, completion_tokens_details: { reasoning_tokens: 0 }, prompt_tokens_details: null });
    assert.equal(h.queue.running, 0);
  }
});

test("authentic MiMo JSON replay preserves null tools with the same text, finish and usage semantics", async () => {
  const h = await setup(async () => new Response(mimoNullableJSON, { headers: { "content-type": "application/json" } }));
  const events = await collect(h.execute(request({ model: { ...descriptor, id: "mimo/fixture", apiModel: "fixture", provider: "mimo" }, upstreamStream: false, think: false })));
  assert.equal(events.filter(event => event.type === "text").map(event => event.text).join(""), "OK");
  assert.equal(events.filter(event => ["thinking", "tool_delta"].includes(event.type)).length, 0);
  assert.deepEqual(events.at(-1).message, { content: "OK", role: "assistant", tool_calls: null });
  assert.equal(events.at(-1).finishReason, "stop");
  assert.deepEqual(events.at(-1).usage, { completion_tokens: 2, prompt_tokens: 13, total_tokens: 15, completion_tokens_details: { reasoning_tokens: 0 }, prompt_tokens_details: null });
  assert.equal(h.queue.running, 0);
});

test("SSE role permits omitted, null and assistant only while invalid roles and delta arrays remain errors", async () => {
  for (const role of [undefined, null, "assistant", "user", "tool", "", 0, false, {}, []]) {
    const h = await setup(async () => sse([chunk({ role, content: "OK", tool_calls: null, reasoning_content: null }, "stop"), "[DONE]"]));
    if (role == null || role === "assistant") {
      assert.equal((await collect(h.execute(request()))).at(-1).message.content, "OK");
    } else await assert.rejects(collect(h.execute(request())), error => error.status === 502 && error.code === "invalid_upstream_response");
    assert.equal(h.queue.running, 0);
  }
  const h = await setup(async () => sse([chunk([], "stop"), "[DONE]"]));
  await assert.rejects(collect(h.execute(request())), error => error.status === 502 && error.code === "invalid_upstream_response");
  assert.equal(h.queue.running, 0);
});

test("authentic MiMo nullable tool fragments retain initial ID/name and assemble argument bytes once", async () => {
  const bytes = new TextEncoder().encode(mimoNullableToolSSE);
  const h = await setup(async () => new Response(new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
    controller.close();
  } }), { headers: { "content-type": "text/event-stream" } }));
  const tools = [{ type: "function", function: { name: "fixture_echo", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } } }];
  const events = await collect(h.execute(request({ model: { ...descriptor, id: "mimo/fixture", apiModel: "fixture", provider: "mimo" }, think: false, tools })));
  const deltas = events.filter(event => event.type === "tool_delta").map(event => event.delta);
  assert.equal(deltas.map(delta => delta.id ?? "").join(""), "call-mimo-fixture");
  assert.equal(deltas.map(delta => delta.function?.name ?? "").join(""), "fixture_echo");
  assert.equal(deltas.map(delta => delta.function?.arguments ?? "").join(""), '{"text": "ok"}');
  assert.equal(deltas.some(delta => delta.id === null || delta.function?.name === null), false);
  assert.deepEqual(events.at(-1).message.tool_calls, [{ id: "call-mimo-fixture", type: "function", function: { arguments: '{"text": "ok"}', name: "fixture_echo" } }]);
  assert.equal(events.at(-1).finishReason, "tool_calls");
  assert.deepEqual(events.at(-1).usage, { completion_tokens: 18, prompt_tokens: 103, total_tokens: 121, completion_tokens_details: { reasoning_tokens: 0 }, prompt_tokens_details: null });
  assert.equal(h.queue.running, 0);
});

test("non-null malformed tool updates and null argument fragments remain upstream errors", async () => {
  const initial = { index: 0, id: "call", type: "function", function: { name: "tool", arguments: "{}" } };
  const invalid = [
    ...[0, false, {}, []].map(id => ({ id })),
    ...[0, false, {}, []].map(name => ({ function: { name } })),
    ...[null, 0, false, {}, []].map(argumentsValue => ({ function: { arguments: argumentsValue } })),
    { type: false },
  ];
  for (const update of invalid) {
    const h = await setup(async () => sse([chunk({ tool_calls: [initial] }), chunk({ role: null, tool_calls: [{ index: 0, ...update }] }, "tool_calls"), "[DONE]"]));
    await assert.rejects(collect(h.execute(request())), error => error.status === 502);
    assert.equal(h.queue.running, 0);
  }
});

test("null tool identity updates may precede real fields but completed calls require both ID and name", async () => {
  const h = await setup(async () => sse([
    chunk({ tool_calls: [{ index: 0, id: null, type: "function", function: { name: null, arguments: "" } }] }),
    chunk({ role: null, tool_calls: [{ index: 0, id: "real-call", function: { name: "tool", arguments: "{}" } }] }, "tool_calls"), "[DONE]",
  ]));
  const events = await collect(h.execute(request()));
  const first = events.find(event => event.type === "tool_delta").delta;
  assert.equal(Object.hasOwn(first, "id"), false);
  assert.equal(Object.hasOwn(first.function, "name"), false);
  assert.deepEqual(events.at(-1).message.tool_calls, [{ id: "real-call", type: "function", function: { name: "tool", arguments: "{}" } }]);
  assert.equal(h.queue.running, 0);
  for (const call of [
    { index: 0, id: null, type: "function", function: { name: "tool", arguments: "{}" } },
    { index: 0, id: "call", type: "function", function: { name: null, arguments: "{}" } },
  ]) {
    const missing = await setup(async () => sse([chunk({ tool_calls: [call] }, "tool_calls"), "[DONE]"]));
    await assert.rejects(collect(missing.execute(request())), error => error.status === 502);
    assert.equal(missing.queue.running, 0);
  }
});

test("JSON and fragmented SSE yield identical text, tools, reasoning, usage and finish", async () => {
  const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }, { type: "function", function: { name: "other", parameters: { type: "object" } } }];
  const calls = [{ id: "a", type: "function", function: { name: "read_file", arguments: '{ "x":1 }' } }, { id: "b", type: "function", function: { name: "other", arguments: '{}' } }];
  const message = { role: "assistant", content: "你好", reasoning_content: "", tool_calls: calls };
  const payload = [chunk({ content: "你", reasoning_content: "", tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read_", arguments: '{ "x":' } }, { index: 1, ...calls[1] }] }), chunk({ content: "好", tool_calls: [{ index: 0, function: { name: "file", arguments: '1 }' } }] }, "length"), { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }, "[DONE]"];
  const a = await setup(async () => json(message));
  const b = await setup(async () => sse(payload));
  const jsonEvents = await collect(a.execute(request({ tools, upstreamStream: false })));
  const streamEvents = await collect(b.execute(request({ tools })));
  assert.deepEqual(streamEvents.at(-1).message, jsonEvents.at(-1).message);
  assert.equal(streamEvents.at(-1).finishReason, "length");
  assert.deepEqual(streamEvents.at(-1).usage, jsonEvents.at(-1).usage);
  assert.equal(streamEvents.filter(e => e.type === "text").map(e => e.text).join(""), "你好");
  assert.equal(streamEvents.filter(e => e.type === "tool_delta" && e.index === 0).map(e => e.delta.function?.arguments || "").join(""), '{ "x":1 }');
  assert.deepEqual(streamEvents.filter(e => e.type === "thinking"), [{ type: "thinking", text: "" }]);
});

test("upstream 429, authentication, quota and 5xx remain errors with bounded explicit status retries", async () => {
  for (const status of [429, 401, 402, 500, 502, 503, 504]) {
    let attempts = 0;
    const h = await setup(async () => { attempts++; return Response.json({ error: { message: "provider failed fixture-key" } }, { status, headers: { "Retry-After": "0" } }); }, { maxRetries: 2 });
    await assert.rejects(collect(h.execute(request())), e => e.status === status && !e.message.includes("fixture-key") && !e.body.includes("fixture-key"));
    assert.equal(attempts, [429, 502, 503, 504].includes(status) ? 3 : 1);
    assert.equal(h.queue.running, 0);
  }
});

test("ambiguous POST network failures and stream failures after output are never replayed or reported done", async () => {
  for (const failure of ["network", "read-error", "truncated", "upstream-error", "finish-without-done"]) {
    let attempts = 0;
    const h = await setup(async () => {
      attempts++;
      if (failure === "network") throw new TypeError("fetch failed fixture-key");
      if (failure === "read-error") return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(chunk({ content: "partial" })) + '\n\n')); setTimeout(() => c.error(new Error("socket disconnected")), 1); } }), { headers: { "content-type": "text/event-stream" } });
      return sse([chunk({ content: "partial" }, failure === "finish-without-done" ? "stop" : null), ...(failure === "upstream-error" ? [{ error: { message: "bad" } }] : [])]);
    }, { maxRetries: 3 });
    const events = [];
    await assert.rejects(async () => { for await (const event of h.execute(request())) events.push(event); });
    assert.equal(attempts, 1);
    assert.equal(events.some(e => e.type === "done"), false);
    assert.equal(h.queue.running, 0);
  }
});

test("Retry-After backoff is cancelled by the total deadline and external abort", async () => {
  for (const [external, retryAfter] of [[false, "5"], [true, "5"], [false, new Date(Date.now() + 5000).toUTCString()]]) {
    const controller = new AbortController();
    let attempts = 0;
    const h = await setup(async () => { attempts++; if (external) setTimeout(() => controller.abort(), 10); return new Response("busy", { status: 429, headers: { "Retry-After": retryAfter } }); }, { maxRetries: 3, requestTimeoutMs: 30 });
    const started = Date.now();
    await assert.rejects(collect(h.execute(request(), { signal: controller.signal })), e => e.code === (external ? "REQUEST_ABORTED" : "REQUEST_TIMEOUT"));
    assert.ok(Date.now() - started < 500);
    assert.equal(attempts, 1);
    assert.equal(h.queue.running, 0);
  }
});

test("one deadline covers queue wait and stalled reads and releases only its own lease", async () => {
  const h = await setup(async () => new Response(new ReadableStream({ start() {}, cancel() {} }), { headers: { "content-type": "text/event-stream" } }), { requestTimeoutMs: 25 });
  const release = await h.queue.acquire();
  await assert.rejects(collect(h.execute(request())), e => e.code === "REQUEST_TIMEOUT");
  assert.equal(h.queue.running, 1);
  assert.equal(h.queue.queue.length, 0);
  release();
  await assert.rejects(collect(h.execute(request())), e => e.code === "REQUEST_TIMEOUT");
  assert.equal(h.queue.running, 0);
});

test("required reasoning fails before sending and exact explicit session scope alone can restore it", async () => {
  const store = createReasoningStore();
  let sent = 0, captured;
  const h = await setup(async (u, init) => { sent++; captured = JSON.parse(init.body); return json({ role: "assistant", content: "answer", reasoning_content: "private" }); }, { reasoningStore: store });
  await collect(h.execute(request({ sessionId: "session-a", think: true })));
  const next = request({ sessionId: "session-a", think: true, tools: [{ type: "function", function: { name: "tool", parameters: { type: "object" } } }], messages: [{ role: "user", content: "question" }, { role: "assistant", content: "answer" }, { role: "user", content: "next" }] });
  await collect(h.execute(next));
  assert.equal(captured.messages[1].reasoning_content, "private");
  await assert.rejects(collect(h.execute({ ...next, messages: next.messages.slice(1) })), e => e.code === "missing_reasoning_history");
  for (const sessionId of [undefined, "session-b"]) await assert.rejects(collect(h.execute({ ...next, sessionId })), e => e.code === "missing_reasoning_history" && e.status === 400);
  h.config.deepseekApiKey = "changed-key";
  await assert.rejects(collect(h.execute(next)), e => e.code === "missing_reasoning_history");
  assert.equal(sent, 2);
});

test("transport bounds JSON/SSE bodies, rejects invalid controls and prevents timer overflow", async () => {
  for (const response of [() => json({ content: "X".repeat(1000) }), () => sse([chunk({ content: "X".repeat(1000) }), "[DONE]"])]) {
    const h = await setup(async () => response(), { maxUpstreamResponseBytes: 100 });
    await assert.rejects(collect(h.execute(request())), e => e.code === "upstream_response_too_large");
    assert.equal(h.queue.running, 0);
  }
  const h = await setup(async () => { throw new Error("Must reject before fetch"); });
  for (const extra of [{ think: "invented" }, { think: false, parameters: { reasoning_effort: "max" } }, { model: null }, { parameters: { model: "escape" } }]) {
    await assert.rejects(collect(h.execute(request(extra))), e => e.status === 400);
  }
  h.config.requestTimeoutMs = 2147483648;
  await assert.rejects(collect(h.execute(request())), RangeError);
});

test("nullable thinking does not erase independent provider controls and multiple choices reject before fetch", async () => {
  let body, sent = 0;
  const h = await setup(async (url, init) => { sent++; body = JSON.parse(init.body); return json({ role: "assistant", content: null, reasoning_content: null }); });
  const result = await collect(h.execute(request({ think: null, parameters: { reasoning_effort: "max" } })));
  assert.equal(body.reasoning_effort, "max");
  assert.deepEqual(body.thinking, { type: "enabled" });
  assert.equal(result.at(-1).message.reasoning_content, null);
  await collect(h.execute(request({ think: null, parameters: { thinking: { type: "disabled" } } })));
  assert.deepEqual(body.thinking, { type: "disabled" });
  await assert.rejects(collect(h.execute(request({ parameters: { n: 2 } }))), e => e.status === 400 && e.code === "unsupported_choices");
  assert.equal(sent, 2);
});

test("invalid native upstream messages/tool calls are provider errors and never succeed", async () => {
  const invalidCall = { id: "call", type: "function", function: { name: "tool", arguments: '{broken}' } };
  for (const response of [
    () => json({ role: "assistant", content: { invalid: true } }),
    () => json([]),
    () => json({ role: "assistant", content: "", reasoning_content: 5 }),
    () => json({ role: "assistant", content: null, tool_calls: [invalidCall] }),
    () => sse([chunk({ tool_calls: [{ index: 0, ...invalidCall }] }, "tool_calls"), "[DONE]"]),
    () => sse([chunk({ tool_calls: [{ index: 0, id: null, type: "function", function: { name: "tool", arguments: '{}' } }] }, "tool_calls"), "[DONE]"]),
    () => sse([chunk({ role: "user", content: "invalid" }, "stop"), "[DONE]"]),
    () => sse([chunk([], "stop"), "[DONE]"]),
  ]) {
    const h = await setup(async () => response());
    const events = [];
    await assert.rejects(async () => { for await (const event of h.execute(request())) events.push(event); }, e => e.status === 502);
    assert.equal(events.some(e => e.type === "done"), false);
  }
});

test("request compression rejects unsupported modes even with no tools", async () => {
  const h = await setup(async () => { throw new Error("Must reject before fetch"); });
  await assert.rejects(collect(h.execute(request({ compressionLevel: "ultra" }))), e => e.status === 400 && e.code === "unsupported_compression");
});

test("deadline aborts an in-flight fetch and consumer return cancels body and releases the lease", async () => {
  let cancelled = false;
  const h = await setup(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(chunk({ content: "first" })) + '\n\n')); }, cancel() { cancelled = true; } }), { headers: { "content-type": "text/event-stream" } }));
  const iterator = h.execute(request());
  assert.equal((await iterator.next()).value.text, "first");
  assert.equal(h.queue.running, 1);
  await iterator.return();
  assert.equal(cancelled, true);
  assert.equal(h.queue.running, 0);
  let receivedSignal;
  const stalled = await setup((url, { signal }) => { receivedSignal = signal; return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })); }, { requestTimeoutMs: 25 });
  await assert.rejects(collect(stalled.execute(request())), e => e.code === "REQUEST_TIMEOUT");
  assert.equal(receivedSignal.aborted, true);
  assert.equal(stalled.queue.running, 0);
});

test("JSON byte reads share cancellation and SSE requires both termination markers", async () => {
  const stalled = await setup(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"choices":')); }, cancel() {} }), { headers: { "content-type": "application/json" } }), { requestTimeoutMs: 25 });
  await assert.rejects(collect(stalled.execute(request({ upstreamStream: false }))), e => e.code === "REQUEST_TIMEOUT");
  for (const records of [[chunk({ content: "first" }), "[DONE]"], [chunk({ content: "first" }, "length")]]) {
    const h = await setup(async () => sse(records));
    const events = [];
    await assert.rejects(async () => { for await (const event of h.execute(request())) events.push(event); }, e => e.code === "truncated_upstream_stream");
    assert.equal(events[0].text, "first");
    assert.equal(events.some(e => e.type === "done"), false);
  }
});

test("JSON done fields cannot impersonate the literal SSE terminator or populate the reasoning cache", async () => {
  for (const forged of [{ done: true }, { done: true, choices: [] }]) {
    const store = createReasoningStore();
    const h = await setup(async () => sse([chunk({ content: "partial", reasoning_content: "must not cache" }, "stop"), forged]), { reasoningStore: store });
    const events = [];
    await assert.rejects(async () => { for await (const event of h.execute(request({ sessionId: "explicit-session" }))) events.push(event); }, e => e.status === 502);
    assert.equal(events.some(event => event.type === "done"), false);
    assert.equal(store.size, 0);
    assert.equal(h.queue.running, 0);
  }
});

test("HTTP provider errors redact decoded credential literals, including JSON escapes", async () => {
  const secret = 'fixture"\\secret';
  const h = await setup(async () => Response.json({ error: { message: "Auth failed " + secret } }, { status: 401 }), { deepseekApiKey: secret });
  await assert.rejects(collect(h.execute(request())), e => e.status === 401 && !e.message.includes(secret) && !e.body.includes(secret));
});

test("identical assistant replies within one session restore reasoning from their own preceding history", async () => {
  const sent = [];
  const reasons = ["reason A", "reason B", "reason C"];
  const h = await setup(async (url, init) => { sent.push(JSON.parse(init.body)); return json({ role: "assistant", content: "OK", reasoning_content: reasons.shift() }); });
  const options = { sessionId: "same-session", think: true, tools: [{ type: "function", function: { name: "tool", parameters: { type: "object" } } }] };
  const history = [{ role: "user", content: "Q1" }];
  await collect(h.execute(request({ ...options, messages: history })));
  history.push({ role: "assistant", content: "OK" }, { role: "user", content: "Q2" });
  await collect(h.execute(request({ ...options, messages: history })));
  history.push({ role: "assistant", content: "OK" }, { role: "user", content: "Q3" });
  await collect(h.execute(request({ ...options, messages: history })));
  assert.equal(sent[2].messages[1].reasoning_content, "reason A");
  assert.equal(sent[2].messages[3].reasoning_content, "reason B");
});

for (const protocol of ["openai", "ollama"]) for (const type of ["text", "thinking", "tool_delta"]) {
  test(`${protocol} paused ${type} reader finalizes on total deadline without disconnect`, async () => {
    const { encodeEvents } = await import("../src/protocol.js");
    let cancelled = 0, finishes = 0;
    const delta = type === "text" ? { content: "first" } : type === "thinking" ? { reasoning_content: "reason" }
      : { tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "read_file", arguments: "" } }] };
    // Native tool fragments wait for completion; text leaves the same call pending.
    const records = [chunk(delta), ...(protocol === "ollama" && type === "tool_delta" ? [chunk({ content: "first" })] : [])];
    const h = await setup(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(records.map(r => `data: ${JSON.stringify(r)}\n\n`).join(""))); },
      cancel() { cancelled++; },
    }), { headers: { "content-type": "text/event-stream" } }), { requestTimeoutMs: type === "thinking" ? 1000 : 50, thinkingTimeoutMs: 50 });
    const client = new AbortController();
    const response = await encodeEvents(h.execute(request({ think: type === "thinking" }), { signal: client.signal }), {
      protocol, operation: "chat", stream: true, signal: client.signal,
      onFinish() { finishes++; }, onCancel() { client.abort(); },
    });
    const reader = response.body.getReader();
    try {
      assert.equal((await reader.read()).done, false);
      assert.equal(h.queue.running, 1);
      // No further downstream demand until well after the total deadline.
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.equal(cancelled, 1, "owned upstream cancelled exactly once");
      assert.equal(h.queue.running, 0, "deadline releases the owned lease without client demand");
      assert.equal(finishes, 1);
      assert.equal(h.releases, 1);
      const failure = new TextDecoder().decode((await reader.read()).value);
      assert.match(failure, /REQUEST_TIMEOUT/);
      assert.doesNotMatch(failure, /\[DONE\]/);
      assert.equal((await reader.read()).done, true);
      assert.equal(finishes, 1);
    } finally { await reader.cancel(); }
    assert.equal(h.queue.running, 0);
    assert.equal(finishes, 1);
    assert.equal(h.releases, 1);
  });
}
