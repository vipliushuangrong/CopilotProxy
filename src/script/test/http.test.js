import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { serve } from "@hono/node-server";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createModelRegistry } from "../src/model-registry.js";
import { supplementCapabilities } from "../src/capability-profiles.js";
import { createProviderTransport } from "../src/provider-transport.js";
import { ConcurrencyQueue } from "../src/concurrency.js";
import { createReasoningStore } from "../src/reasoning-cache.js";
import { upstreamFixture, jsonReply, sseRecord } from "./fixtures/upstream.js";
import { mimoNullableSSE, mimoNullableJSON, mimoNullableToolSSE } from "./fixtures/mimo-nullable.js";

const tool = { type: "function", function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } };
async function fixture(t, handler = (_, res) => jsonReply(res), overrides = {}, models) {
  const upstream = await upstreamFixture(handler, models);
  const config = { ...loadConfig({ env: {}, envPath: undefined }), baseUrlDeepSeek: upstream.url,
    deepseekApiKey: "fixture-credential", mimoApiKey: "", maxRetries: 0, ...overrides };
  const registry = createModelRegistry(config);
  await registry.list();
  const queue = new ConcurrencyQueue(2, "http", { maxQueueSize: 16, timeoutMs: 1000 });
  const manager = { acquireModel: (_, opts) => queue.acquire(0, opts) };
  const reasoningStore = createReasoningStore();
  const lifecycle = {};
  const app = createApp({ config, registry, reasoningStore, lifecycle,
    executeChat: createProviderTransport({ config, manager, reasoningStore }) });
  const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: 0 });
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { lifecycle.abortAll?.(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); await upstream.close(); });
  const post = (path, body, headers = {}) => fetch(url + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { url, post, upstream, queue, registry, config, lifecycle, reasoningStore, app };
}
const request = { model: "ds/Future:Case", messages: [{ role: "user", content: "hello" }] };

test("actual HTTP catalog IDs roundtrip into show without fabricated model variants", async t => {
  const f = await fixture(t);
  const models = await (await fetch(f.url + "/v1/models")).json();
  assert.deepEqual(models.data.map(m => m.id), ["ds/Future:Case"]);
  const tags = await (await fetch(f.url + "/api/tags")).json();
  assert.equal(tags.models[0].model, "ds/Future:Case");
  const response = await f.post("/api/show", { model: tags.models[0].model + ":latest" });
  assert.equal(response.status, 200);
  const show = await response.json();
  assert.ok(show.capabilities.includes("tools"));
  assert.equal(show.model_info["general.context_length"], 8192);
  const architecture = show.model_info["general.architecture"];
  assert.equal(architecture, "copilotproxy");
  assert.equal(show.model_info[architecture + ".context_length"], 8192);
  assert.equal(show.model_info["general.basename"], "Future:Case");
  assert.equal(show.model_info["copilotproxy.namespace_kind"], "gateway_compatibility");
  assert.deepEqual(show.thinking.values, [false, true, "low", "high"]);
  assert.deepEqual((await (await fetch(f.url + "/api/ps")).json()).models, []);
});

test("actual HTTP validates model, JSON and byte limit before upstream", async t => {
  const f = await fixture(t, undefined, { maxRequestBodyBytes: 1024 });
  for (const [body, status] of [[{ messages: [] }, 400], [{ ...request, model: "missing" }, 404],
    [{ ...request, messages: [{ role: "user", content: "界".repeat(400) }] }, 413]]) {
    assert.equal((await f.post("/api/chat", body)).status, status);
  }
  assert.equal((await fetch(f.url + "/api/chat", { method: "POST", body: "{" })).status, 400);
  assert.equal(f.upstream.calls.length, 0);
});

test("native default NDJSON and stream false JSON preserve newlines, thinking, usage and finish", async t => {
  const f = await fixture(t, (_, res) => jsonReply(res, undefined, "length"));
  for (const path of ["/api/chat", "/api/generate"]) {
    const body = path.endsWith("generate") ? { model: request.model, prompt: "hello" } : request;
    const response = await f.post(path, body);
    assert.match(response.headers.get("content-type"), /application\/x-ndjson/);
    const chunks = (await response.text()).trim().split("\n").map(JSON.parse);
    assert.equal(chunks.filter(c => c.done).length, 1);
    assert.equal(chunks.map(c => c.message?.content ?? c.response ?? "").join(""), "hello\nworld");
    assert.equal(chunks.at(-1).done_reason, "length");
    assert.equal(chunks.at(-1).eval_count, 9);
    const jsonResponse = await f.post(path, { ...body, stream: false });
    assert.match(jsonResponse.headers.get("content-type"), /application\/json/);
    const data = await jsonResponse.json();
    assert.equal(data.message?.thinking ?? data.thinking, "reason");
    assert.equal(data.message?.content ?? data.response, "hello\nworld");
  }
});

test("local-only actions return honest 501 and management rejects hostile browser headers", async t => {
  const f = await fixture(t);
  for (const path of ["/api/pull", "/api/copy", "/api/embed", "/api/embeddings", "/api/create"]) {
    assert.equal((await f.post(path, { model: request.model })).status, 501);
  }
  for (const headers of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, { host: "evil.example" }]) {
    assert.equal((await rawGet(f.url + "/stop", headers)).status, 403);
  }
  assert.equal((await f.post("/api/refresh", {})).status, 200);
});

function rawGet(url, headers = {}, localAddress) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers, localAddress }, res => {
      let text = ""; res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    }).on("error", reject);
  });
}
async function until(predicate, timeout = 900) {
  const start = Date.now();
  while (!predicate()) { if (Date.now() - start >= timeout) assert.fail("condition did not settle within " + timeout + "ms"); await new Promise(resolve => setTimeout(resolve, 5)); }
}

test("trusted actual Node peer overrides forged loopback Host and forwarded headers", async t => {
  const address = Object.values(networkInterfaces()).flat().find(item => item.family === "IPv4" && !item.internal)?.address;
  if (!address) { t.skip("No nonloopback local network interface"); return; }
  const f = await fixture(t);
  const response = await rawGet(f.url.replace("127.0.0.1", address) + "/api/stats", { host: "localhost", "x-forwarded-for": "127.0.0.1" }, address);
  assert.equal(response.status, 403);
  assert.equal((await rawGet(f.url + "/api/stats")).status, 200);
});

test("native image/schema/tools and large complete histories reach upstream without alteration", async t => {
  const f = await fixture(t);
  const big = "工具\n".repeat(90000);
  const image = "iVBORw0KGgo=";
  const schema = { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false };
  const response = await f.post("/api/chat", { model: request.model, stream: false, think: true, tools: [tool], format: schema,
    options: { num_predict: 32, temperature: 0, top_p: 0.5, stop: ["END"] }, messages: [
      { role: "system", content: "keep every instruction\n" },
      { role: "user", content: "inspect", images: [image] },
      { role: "assistant", content: "", thinking: "native reason", tool_calls: [{ id: "call-A", function: { name: "read_file", arguments: { path: "C:\\file" } } }] },
      { role: "tool", tool_name: "read_file", content: big },
      { role: "user", content: "continue" } ] });
  assert.equal(response.status, 200, await response.text());
  const sent = f.upstream.calls[0];
  assert.deepEqual(sent.messages[1].content, [{ type: "text", text: "inspect" }, { type: "image_url", image_url: { url: "data:image/png;base64," + image } }]);
  assert.equal(sent.messages[2].reasoning_content, "native reason");
  assert.equal(sent.messages[2].tool_calls[0].function.arguments, '{"path":"C:\\\\file"}');
  assert.equal(sent.messages[3].content, big);
  assert.equal(sent.messages[3].tool_call_id, "call-A");
  assert.equal(sent.messages[3].tool_name, undefined);
  assert.deepEqual(sent.response_format.json_schema.schema, schema);
  assert.deepEqual(sent.tools, [tool]);
  assert.equal(sent.max_tokens, 32); assert.equal(sent.temperature, 0); assert.equal(sent.messages.length, 5);
});

test("OpenAI SSE emits tool argument/name fragments once and keeps real usage and finish", async t => {
  const f = await fixture(t, (_, res) => {
    res.setHeader("content-type", "text/event-stream");
    sseRecord(res, { reasoning_content: "think\n" });
    sseRecord(res, { content: "hello\n", tool_calls: [{ index: 0, id: "call-A", type: "function", function: { name: "read_", arguments: '{"pa' } }] });
    sseRecord(res, { content: "world", tool_calls: [{ index: 0, function: { name: "file", arguments: 'th":"x"}' } }] }, "tool_calls");
    res.write('data: {"choices":[],"usage":{"prompt_tokens":17,"completion_tokens":9,"total_tokens":26}}\n\n');
    res.end("data: [DONE]\n\n");
  });
  const response = await f.post("/v1/chat/completions", { ...request, stream: true, tools: [tool] });
  assert.equal(response.status, 200);
  const records = (await response.text()).split("\n\n").filter(Boolean).map(line => line.slice(6));
  assert.equal(records.pop(), "[DONE]");
  const chunks = records.map(JSON.parse);
  assert.equal(chunks.map(c => c.choices[0].delta.content ?? "").join(""), "hello\nworld");
  const deltas = chunks.flatMap(c => c.choices[0].delta.tool_calls ?? []);
  assert.equal(deltas.map(d => d.function?.arguments ?? "").join(""), '{"path":"x"}');
  assert.equal(deltas.map(d => d.function?.name ?? "").join(""), "read_file");
  assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
  assert.equal(chunks.at(-1).usage.total_tokens, 26);
});

test("actual localhost HTTP replays authentic MiMo nullable shapes through JSON and SSE downstream", async t => {
  for (const [contentType, raw] of [["text/event-stream", mimoNullableSSE], ["application/json", mimoNullableJSON]]) {
    const upstream = await upstreamFixture((_, res) => { res.setHeader("content-type", contentType); res.end(raw); }, [{ id: "mimo-fixture", capabilities: { chat: true, thinking: true } }]);
    t.after(upstream.close);
    const f = await fixture(t, undefined, { deepseekApiKey: "", mimoApiKey: "fixture-mimo", baseUrlMiMo: upstream.url });
    for (const stream of [false, true]) {
      const response = await f.post("/v1/chat/completions", { model: "mimo/mimo-fixture", messages: request.messages, stream, thinking: { type: "disabled" }, max_completion_tokens: 8 });
      assert.equal(response.status, 200);
      if (!stream) {
        const data = await response.json();
        assert.equal(data.choices[0].message.content, "OK");
        assert.equal(data.choices[0].message.tool_calls ?? null, null);
        assert.equal(data.choices[0].finish_reason, "stop");
        assert.deepEqual(data.usage, { completion_tokens: 2, prompt_tokens: 13, total_tokens: 15, completion_tokens_details: { reasoning_tokens: 0 }, prompt_tokens_details: null });
        if (contentType === "text/event-stream") assert.equal(data.choices[0].message.reasoning_content, null);
        else assert.equal(data.choices[0].message.tool_calls, null);
      } else {
        const records = (await response.text()).split("\n\n").filter(Boolean).map(line => line.slice(6));
        assert.equal(records.pop(), "[DONE]");
        const chunks = records.map(JSON.parse);
        assert.equal(chunks.map(record => record.choices[0].delta.content ?? "").join(""), "OK");
        assert.equal(chunks.some(record => record.error || record.choices[0].delta.tool_calls || typeof record.choices[0].delta.reasoning_content === "string"), false);
        assert.equal(chunks.at(-1).choices[0].finish_reason, "stop");
        assert.deepEqual(chunks.at(-1).usage, { completion_tokens: 2, prompt_tokens: 13, total_tokens: 15, completion_tokens_details: { reasoning_tokens: 0 }, prompt_tokens_details: null });
      }
      await until(() => f.queue.running === 0);
    }
    assert.equal(upstream.calls.length, 2);
  }
});

test("actual localhost HTTP preserves authentic MiMo nullable tool updates through JSON and SSE downstream", async t => {
  const upstream = await upstreamFixture((_, res) => { res.setHeader("content-type", "text/event-stream"); res.end(mimoNullableToolSSE); }, [{ id: "mimo-fixture", capabilities: { chat: true, tools: true, thinking: true } }]);
  t.after(upstream.close);
  const f = await fixture(t, undefined, { deepseekApiKey: "", mimoApiKey: "fixture-mimo", baseUrlMiMo: upstream.url });
  const tools = [{ type: "function", function: { name: "fixture_echo", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } } }];
  for (const stream of [false, true]) {
    const response = await f.post("/v1/chat/completions", { model: "mimo/mimo-fixture", messages: request.messages, tools, stream, thinking: { type: "disabled" }, max_completion_tokens: 128 });
    assert.equal(response.status, 200);
    if (!stream) {
      const data = await response.json();
      assert.deepEqual(data.choices[0].message.tool_calls, [{ id: "call-mimo-fixture", type: "function", function: { arguments: '{"text": "ok"}', name: "fixture_echo" } }]);
      assert.equal(data.choices[0].finish_reason, "tool_calls");
      assert.equal(data.usage.total_tokens, 121);
    } else {
      const records = (await response.text()).split("\n\n").filter(Boolean).map(line => line.slice(6));
      assert.equal(records.pop(), "[DONE]");
      const chunks = records.map(JSON.parse);
      const deltas = chunks.flatMap(record => record.choices[0].delta.tool_calls ?? []);
      assert.equal(deltas.map(delta => delta.id ?? "").join(""), "call-mimo-fixture");
      assert.equal(deltas.map(delta => delta.function?.name ?? "").join(""), "fixture_echo");
      assert.equal(deltas.map(delta => delta.function?.arguments ?? "").join(""), '{"text": "ok"}');
      assert.equal(deltas.some(delta => delta.id === null || delta.function?.name === null), false);
      assert.equal(chunks.at(-1).choices[0].finish_reason, "tool_calls");
      assert.equal(chunks.at(-1).usage.total_tokens, 121);
    }
    await until(() => f.queue.running === 0);
  }
});

test("native emitted assistant cache roundtrips object arguments and null content under exact explicit session", async t => {
  const f = await fixture(t, (_, res, n) => n === 1 ? jsonReply(res, { role: "assistant", content: null,
    reasoning_content: "secret reason", tool_calls: [{ id: "call-A", type: "function", function: { name: "read_file", arguments: '{ "path" : "x" }' } }] }, "tool_calls") : jsonReply(res));
  const first = await (await f.post("/api/chat", { ...request, tools: [tool], stream: false, session_id: "explicit", think: true })).json();
  assert.equal(first.message.content, "");
  assert.deepEqual(first.message.tool_calls[0].function.arguments, { path: "x" });
  delete first.message.thinking;
  const followup = { ...request, stream: false, tools: [tool], think: true, session_id: "explicit",
    messages: [...request.messages, first.message, { role: "tool", tool_name: "read_file", content: "result" }, { role: "user", content: "next" }] };
  const second = await f.post("/api/chat", followup);
  assert.equal(second.status, 200, await second.text());
  assert.equal(f.upstream.calls[1].messages[1].reasoning_content, "secret reason");
  for (const modified of [{ ...followup, session_id: "other" }, { ...followup, session_id: undefined },
    { ...followup, messages: [{ role: "user", content: "changed context" }, ...followup.messages.slice(1)] }]) {
    assert.equal((await f.post("/api/chat", modified)).status, 400);
  }
  first.message.thinking = "native wins";
  assert.equal((await f.post("/api/chat", followup)).status, 200);
  assert.equal(f.upstream.calls.at(-1).messages[1].reasoning_content, "native wins");
});

test("identical native replies in one session recover distinct reasoning from exact turn prefixes", async t => {
  const f = await fixture(t, (_, res, n) => jsonReply(res, { role: "assistant", content: "OK", reasoning_content: n === 1 ? "A" : "B" }));
  const send = messages => f.post("/api/chat", { ...request, messages, stream: false, session_id: "one", think: true, tools: [tool] });
  const a = (await (await send(request.messages)).json()).message; delete a.thinking;
  const middle = [...request.messages, a, { role: "user", content: "turn 2" }];
  const b = (await (await send(middle)).json()).message; delete b.thinking;
  assert.equal((await send([...middle, b, { role: "user", content: "turn 3" }])).status, 200);
  assert.equal(f.upstream.calls[2].messages[1].reasoning_content, "A");
  assert.equal(f.upstream.calls[2].messages[3].reasoning_content, "B");
});

test("upstream pre-response rejection stays HTTP error and aborted wait releases lease under one second", async t => {
  const f = await fixture(t, (body, res) => {
    if (body.messages[0].content === "reject") { res.writeHead(401, { "content-type": "application/json" }); res.end('{"error":{"message":"denied"}}'); }
  });
  const response = await f.post("/api/chat", { ...request, messages: [{ role: "user", content: "reject" }] });
  assert.equal(response.status, 401);
  assert.match((await response.json()).error, /denied/);
  const controller = new AbortController();
  const pending = fetch(f.url + "/api/chat", { method: "POST", body: JSON.stringify(request), signal: controller.signal }).catch(error => error);
  await until(() => f.queue.running === 1);
  controller.abort();
  await pending;
  await until(() => f.queue.running === 0);
  assert.equal((await (await fetch(f.url + "/api/stats")).json()).active_requests, 0);
});

test("stalled downstream disconnect closes yielded iterator and releases real transport lease under one second", async t => {
  let sent = 0;
  const f = await fixture(t, async (_, res) => {
    res.setHeader("content-type", "text/event-stream");
    const payload = "x".repeat(65536);
    while (!res.destroyed && sent < 10000) {
      sent++;
      if (!res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: payload }, finish_reason: null }] })}\n\n`)) {
        await new Promise(resolve => {
          const finish = () => { res.off("drain", finish); res.off("close", finish); resolve(); };
          res.once("drain", finish); res.once("close", finish);
        });
      }
    }
  }, { maxUpstreamResponseBytes: 1000000000 });
  const req = http.request(f.url + "/api/chat", { method: "POST", headers: { "content-type": "application/json" } });
  req.on("error", () => {});
  req.end(JSON.stringify(request));
  const [response] = await once(req, "response");
  response.pause();
  await new Promise(resolve => setTimeout(resolve, 150));
  const before = sent;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(sent - before < 100, "upstream must stop growing while downstream is stalled");
  assert.equal(f.queue.running, 1);
  response.destroy(); req.destroy();
  await until(() => f.queue.running === 0);
});

test("inline completions keep literal newlines and reject unsupported multi-choice and suffix requests", async t => {
  const f = await fixture(t);
  for (const path of ["/v1/completions", "/v1/engines/copilot-codex/completions"]) {
    const response = await f.post(path, { model: request.model, prompt: "complete", max_tokens: 17 });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].text, "hello\nworld");
    assert.equal(f.upstream.calls.at(-1).max_tokens, 17);
    for (const fields of [{ n: 2 }, { suffix: "tail" }, { echo: true }, { best_of: 2 }]) {
      const failure = await f.post(path, { model: request.model, prompt: "x", ...fields });
      assert.ok([400, 501].includes(failure.status), JSON.stringify(fields));
    }
  }
});

test("official missing-field supplements serve MiMo tools/context while API wins and future models survive", async t => {
  const models = [{ id: "mimo-v2.6-pro" }, { id: "mimo-v2.6-flash", context_window: 1234, capabilities: { tools: false, thinking: false } },
    { id: "mimo-v2.5-asr" }, { id: "future-chat-2030" }];
  const upstream = await upstreamFixture((_, res) => jsonReply(res), models);
  t.after(upstream.close);
  const f = await fixture(t, undefined, { deepseekApiKey: "", mimoApiKey: "fixture-mimo", baseUrlMiMo: upstream.url });
  const show = await (await f.post("/api/show", { model: "mimo/mimo-v2.6-pro" })).json();
  assert.ok(show.capabilities.includes("tools"));
  assert.equal(show.model_info["general.context_length"], 1048576);
  assert.deepEqual(show.thinking, { values: [false, true], default: true });
  const explicit = await (await f.post("/api/show", { model: "mimo/mimo-v2.6-flash" })).json();
  assert.equal(explicit.model_info["general.context_length"], 1234);
  assert.ok(!explicit.capabilities.includes("tools"));
  assert.equal(explicit.thinking, undefined);
  const list = await (await fetch(f.url + "/v1/models")).json();
  assert.ok(list.data.some(m => m.id === "mimo/future-chat-2030"));
  assert.ok(!list.data.some(m => m.id === "mimo/mimo-v2.5-asr"));
  for (const fields of [{ reasoning_effort: "low" }, { reasoning: { effort: "high" } }]) {
    assert.equal((await f.post("/v1/chat/completions", { ...request, model: "mimo/mimo-v2.6-pro", max_tokens: 128, ...fields })).status, 200);
    assert.deepEqual(upstream.calls.at(-1).thinking, { type: "enabled" });
    assert.equal(upstream.calls.at(-1).reasoning_effort, undefined);
    assert.equal(upstream.calls.at(-1).max_completion_tokens, 128);
    assert.equal(upstream.calls.at(-1).max_tokens, undefined);
  }
  for (const fields of [{ reasoning_effort: "random" }, { reasoning_effort: "low", reasoning: { effort: "high" } }, { think: false, reasoning_effort: "low" }]) {
    assert.equal((await f.post("/v1/chat/completions", { ...request, model: "mimo/mimo-v2.6-pro", ...fields })).status, 400);
  }
  assert.equal((await f.post("/api/chat", { ...request, model: "mimo/mimo-v2.6-pro", think: "enabled" })).status, 400);
  assert.equal((await f.post("/v1/chat/completions", { ...request, model: "mimo/mimo-v2.6-pro", max_tokens: 128, max_completion_tokens: 256 })).status, 400);
  assert.equal((await f.post("/api/generate", { model: "mimo/mimo-v2.6-pro", prompt: "x", options: { num_predict: 64 }, stream: false })).status, 200);
  assert.equal(upstream.calls.at(-1).max_completion_tokens, 64);
});

test("HTTP prevalidation rejects malformed tool definitions and empty messages before fetch", async t => {
  const f = await fixture(t);
  for (const fields of [{ messages: [] }, { tools: [{}] }, { tools: [{ type: "function", function: { name: "" } }] },
    { tools: [tool, tool] }, { tools: [{ type: "function", function: { name: "bad", parameters: "wrong" } }] }]) {
    assert.equal((await f.post("/v1/chat/completions", { ...request, ...fields })).status, 400, JSON.stringify(fields));
  }
  assert.equal(f.upstream.calls.length, 0);
  assert.equal((await f.post("/api/chat", { ...request, options: { constructor: 1 } })).status, 501);
  assert.equal(f.upstream.calls.length, 0);
});

test("chunked multibyte HTTP body limit is enforced without relying on Content-Length", async t => {
  const f = await fixture(t, undefined, { maxRequestBodyBytes: 100 });
  const response = await new Promise((resolve, reject) => {
    const req = http.request(f.url + "/api/chat", { method: "POST", headers: { "transfer-encoding": "chunked" } }, res => {
      res.resume(); res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.write('{"model":"ds/Future:Case","messages":[{"role":"user","content":"');
    req.end("界".repeat(40) + '"}]}');
  });
  assert.equal(response, 413);
  assert.equal(f.upstream.calls.length, 0);
});

test("session cancellation clears its running and queued requests while preserving another session", { timeout: 4000 }, async t => {
  const pendingResponses = new Map();
  const f = await fixture(t, (body, res) => { pendingResponses.set(body.messages[0].content, res); });
  const send = session_id => f.post("/api/chat", { ...request, messages: [{ role: "user", content: session_id }], session_id, stream: false });
  const a = send("A"), b = send("B"), queued = send("A");
  await until(() => f.queue.running === 2 && f.queue.queue.length === 1);
  const ps = await (await fetch(f.url + "/api/ps")).json();
  assert.equal(ps.models[0].model, request.model);
  assert.equal(ps.models[0].active_requests, 3);
  const stop = await f.post("/api/session/stop", { sessionId: "A" });
  assert.equal(stop.status, 200);
  assert.equal((await stop.json()).cancelled_requests, 2);
  await until(() => f.queue.running === 1 && f.queue.queue.length === 0);
  assert.equal((await a).status, 499);
  assert.equal((await queued).status, 499);
  jsonReply(pendingResponses.get("B"));
  assert.equal((await b).status, 200);
  await until(() => f.queue.running === 0);
});

test("native null reasoning survives JSON history roundtrip", async t => {
  const f = await fixture(t, (_, res) => jsonReply(res, { role: "assistant", content: null, reasoning_content: null }));
  const response = await f.post("/api/chat", { ...request, stream: false });
  const data = await response.json();
  assert.equal(data.message.reasoning_content, null);
  assert.equal(data.message.thinking, undefined);
  assert.equal((await f.post("/api/chat", { ...request, stream: false, think: false, messages: [...request.messages, data.message, { role: "user", content: "again" }] })).status, 200);
});

test("concurrent OpenAI and native requests preserve per-request model and session context", async t => {
  const f = await fixture(t, (body, res) => jsonReply(res, { role: "assistant", content: body.messages[0].content, reasoning_content: body.messages[0].content + "-reason" }));
  const logs = [];
  f.lifecycle.onRequest = metadata => { const entry = { ...metadata }; logs.push(entry); return () => { entry.finished = true; }; };
  const replies = await Promise.all(Array.from({ length: 10 }, async (_, i) => {
    const protocol = i % 2 ? "openai" : "ollama";
    const response = await f.post(protocol === "openai" ? "/v1/chat/completions" : "/api/chat", {
      ...request, messages: [{ role: "user", content: "request-" + i }], stream: false, session_id: "session-" + i,
    }, { "user-agent": i % 2 ? "VisualStudio" : "VisualStudioCode" });
    assert.equal(response.status, 200);
    const data = await response.json();
    return data.message?.content ?? data.choices[0].message.content;
  }));
  assert.deepEqual(replies, Array.from({ length: 10 }, (_, i) => "request-" + i));
  assert.equal(logs.filter(log => log.tag === "VSCode" && log.finished).length, 5);
  assert.equal(logs.filter(log => log.tag === "VisualStudio" && log.finished).length, 5);
});

test("native streamed emitted assistant including extension fields is the exact cache identity", async t => {
  const f = await fixture(t, (_, res, n) => n === 1 ? jsonReply(res, { role: "assistant", content: null, reasoning_content: "native stream reasoning", annotation: "preserved",
    tool_calls: [{ id: "call-A", type: "function", function: { name: "read_file", arguments: '{ "path": "x" }' } }] }, "tool_calls") : jsonReply(res));
  const response = await f.post("/api/chat", { ...request, session_id: "stream", tools: [tool] });
  const chunks = (await response.text()).trim().split("\n").map(JSON.parse);
  const assistant = { ...chunks.at(-1).message, content: chunks.map(chunk => chunk.message.content).join("") };
  assert.equal(assistant.annotation, "preserved");
  assert.deepEqual(assistant.tool_calls[0].function.arguments, { path: "x" });
  assert.equal((await f.post("/api/chat", { ...request, session_id: "stream", stream: false, tools: [tool], messages: [
    ...request.messages, assistant, { role: "tool", tool_name: "read_file", content: "result" }, { role: "user", content: "continue" },
  ] })).status, 200);
  assert.equal(f.upstream.calls[1].messages[1].reasoning_content, "native stream reasoning");
});

test("malformed upstream after streaming text emits a protocol error without success termination", async t => {
  const f = await fixture(t, (_, res) => {
    res.setHeader("content-type", "text/event-stream");
    sseRecord(res, { content: "prefix" });
    res.end("data: malformed\n\n");
  });
  for (const path of ["/api/chat", "/v1/chat/completions"]) {
    const response = await f.post(path, { ...request, stream: true });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /prefix/); assert.match(text, /error/);
    assert.doesNotMatch(text, /\[DONE\]|"done":true/);
    await until(() => f.queue.running === 0);
  }
});

test("officially declared none effort remains exact in native show and requests", async t => {
  const f = await fixture(t, undefined, {}, [{ id: "Future:Case", capabilities: { thinking: true }, effort: { supported_levels: ["none", "low"], default_level: "none" } }]);
  const show = await (await f.post("/api/show", { model: request.model })).json();
  assert.deepEqual(show.thinking.values, [false, true, "none", "low"]);
  assert.equal((await f.post("/api/chat", { ...request, stream: false, think: "none" })).status, 200);
  assert.deepEqual(f.upstream.calls[0].thinking, { type: "disabled" });
});

test("API effort restrictions cannot become positive binary compatibility aliases", async t => {
  for (const [id, levels] of [["mimo-v2.6-pro", ["none"]], ["mimo-v2.6-pro", []], ["future-effort-model", null]]) {
    const upstream = await upstreamFixture((_, res) => jsonReply(res), [{ id, capabilities: { thinking: true },
      ...(levels === null ? {} : { effort: { supported_levels: levels, default_level: "none" } }) }]);
    t.after(upstream.close);
    const f = await fixture(t, undefined, { deepseekApiKey: "", mimoApiKey: "fixture-mimo", baseUrlMiMo: upstream.url });
    for (const fields of [{ reasoning_effort: "high" }, { reasoning: { effort: "high" } }]) {
      const response = await f.post("/v1/chat/completions", { ...request, model: "mimo/" + id, ...fields });
      assert.equal(response.status, 400, JSON.stringify({ id, levels, fields }));
      assert.equal(upstream.calls.length, 0, "undeclared effort must fail before upstream");
    }
    if (levels?.includes("none")) {
      const show = await (await f.post("/api/show", { model: "mimo/" + id })).json();
      assert.deepEqual(show.thinking.values, [false, true, "none"]);
      assert.equal((await f.post("/v1/chat/completions", { ...request, model: "mimo/" + id, reasoning_effort: "none" })).status, 200);
      assert.deepEqual(upstream.calls[0].thinking, { type: "disabled" });
      assert.equal(upstream.calls[0].reasoning_effort, "none");
    }
  }
});

test("documented additional MiMo image profiles surface through discovery and preserve native/OpenAI image inputs", async t => {
  const ids = ["mimo-v2.6-pro-ultraspeed", "mimo-v2.5"];
  const upstream = await upstreamFixture((_, res) => jsonReply(res), [...ids, "future-image-model"].map(id => ({ id })));
  t.after(upstream.close);
  const f = await fixture(t, undefined, { deepseekApiKey: "", mimoApiKey: "fixture-mimo", baseUrlMiMo: upstream.url });
  const tags = await (await fetch(f.url + "/api/tags")).json();
  assert.deepEqual(tags.models.map(model => model.model), [...ids, "future-image-model"].map(id => "mimo/" + id));
  const listed = await (await fetch(f.url + "/v1/models")).json();
  for (const id of ids) {
    const model = "mimo/" + id;
    const show = await (await f.post("/api/show", { model })).json();
    assert.ok(show.capabilities.includes("vision"), id);
    assert.ok(listed.data.find(item => item.id === model).capabilities.includes("vision"), id);
    assert.equal(show.model_info["copilotproxy.context_length"], undefined);
    assert.equal(show.model_info["general.max_output_tokens"], undefined);
    assert.deepEqual(supplementCapabilities(f.registry.resolve(model)).inputModalities, ["text", "image"]);
    const png = "iVBORw0KGgo=";
    assert.equal((await f.post("/api/chat", { model, stream: false, messages: [{ role: "user", content: "inspect", images: [png] }] })).status, 200);
    assert.equal(upstream.calls.at(-1).model, id);
    assert.deepEqual(upstream.calls.at(-1).messages[0].content, [
      { type: "text", text: "inspect" }, { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
    ]);
    const content = [{ type: "text", text: "inspect URL" }, { type: "image_url", image_url: { url: "https://example.invalid/image.png", detail: "high" } }];
    assert.equal((await f.post("/v1/chat/completions", { model, messages: [{ role: "user", content }] })).status, 200);
    assert.equal(upstream.calls.at(-1).model, id);
    assert.deepEqual(upstream.calls.at(-1).messages[0].content, content);
  }
  const future = await (await f.post("/api/show", { model: "mimo/future-image-model" })).json();
  assert.ok(!future.capabilities.includes("vision"));
  assert.equal(supplementCapabilities(f.registry.resolve("mimo/future-image-model")).inputModalities, null);
});

test("additional MiMo image supplements keep explicit API nonvision and text-only restrictions", async t => {
  const upstream = await upstreamFixture((_, res) => jsonReply(res), [
    { id: "mimo-v2.6-pro-ultraspeed", capabilities: { vision: false } },
    { id: "mimo-v2.5", input_modalities: ["text"] },
  ]);
  t.after(upstream.close);
  const f = await fixture(t, undefined, { deepseekApiKey: "", mimoApiKey: "fixture-mimo", baseUrlMiMo: upstream.url });
  for (const id of ["mimo-v2.6-pro-ultraspeed", "mimo-v2.5"]) {
    const model = "mimo/" + id;
    const show = await (await f.post("/api/show", { model })).json();
    assert.ok(!show.capabilities.includes("vision"));
    assert.equal(supplementCapabilities(f.registry.resolve(model)).capabilities.vision, false);
    assert.equal((await f.post("/api/chat", { model, messages: [{ role: "user", content: "inspect", images: ["iVBORw0KGgo="] }] })).status, 400);
  }
  assert.deepEqual(supplementCapabilities(f.registry.resolve("mimo/mimo-v2.5")).inputModalities, ["text"]);
  assert.equal(upstream.calls.length, 0);
});

for (const path of ["/v1/chat/completions", "/api/chat"]) {
  test(`${path} replays its returned MiMo JSON assistant with null tool_calls`, async t => {
    const f = await fixture(t, (_, res) => { res.setHeader("content-type", "application/json"); res.end(mimoNullableJSON); });
    const first = await f.post(path, { ...request, stream: false, think: false });
    assert.equal(first.status, 200);
    const data = await first.json();
    const assistant = data.message ?? data.choices[0].message;
    assert.equal(assistant.tool_calls, null);
    const messages = [...request.messages, assistant, { role: "user", content: "next" }];
    const next = await f.post(path, { ...request, messages, stream: false, think: false });
    assert.equal(next.status, 200, await next.text());
    assert.equal(f.upstream.calls.length, 2);
    assert.deepEqual(f.upstream.calls[1].messages, messages);
    for (const tool_calls of [{}, "invalid", 42, false]) {
      const invalid = await f.post(path, { ...request, messages: [...request.messages, { ...assistant, tool_calls }], stream: false });
      assert.equal(invalid.status, 400);
    }
    assert.equal(f.upstream.calls.length, 2);
  });
}

for (const path of ["/v1/chat/completions", "/api/chat"]) {
  test(`${path} paused response deadline clears actual app active requests`, async t => {
    const f = await fixture(t, (_, res) => {
      res.setHeader("content-type", "text/event-stream");
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "first" }, finish_reason: null }] })}\n\n`);
    }, { requestTimeoutMs: 100, thinkingTimeoutMs: 100 });
    const response = await f.app.fetch(new Request(f.url + path, { method: "POST", body: JSON.stringify({ ...request, stream: true, think: false }) }));
    const reader = response.body.getReader(); t.after(() => reader.cancel());
    assert.equal((await reader.read()).done, false);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(f.queue.running, 0);
    assert.equal((await (await fetch(f.url + "/api/stats")).json()).active_requests, 0);
    assert.match(new TextDecoder().decode((await reader.read()).value), /REQUEST_TIMEOUT/);
    assert.equal((await reader.read()).done, true);
  });
}
