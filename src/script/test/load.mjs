// Explicit local-only acceptance workload. Never imported by npm test.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { fork } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const limits = { active: 15, queued: 35, cacheEntries: 64, cacheBytes: 131072, cacheTtlMs: 1000 };
const model = "ds/Load:Future";
const reasoning = "r".repeat(4096);

if (process.argv.includes("--worker")) {
  // Imports occur only after the parent supplies a private, empty fixture env.
  const { config } = await import("../src/polyfill.js");
  const { startServer } = await import("../src/server.js");
  const { ModelConcurrencyManager } = await import("../src/concurrency.js");
  const { createReasoningStore } = await import("../src/reasoning-cache.js");
  const { createProviderTransport } = await import("../src/provider-transport.js");
  const { setPlainMode } = await import("../src/logger.js");
  setPlainMode(true);
  const store = createReasoningStore({ maxEntries: limits.cacheEntries, maxBytes: limits.cacheBytes, ttlMs: limits.cacheTtlMs });
  const fixtureFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    assert.equal(new URL(url).origin, new URL(config.baseUrlDeepSeek).origin, "benchmark upstream must remain local");
    return fixtureFetch(url, options);
  };
  const running = await startServer({ serverConfig: { ...config, port: 0 }, reasoningStore: store,
    executeChat: createProviderTransport({ config, reasoningStore: store }) });
  const stats = () => ({ ...ModelConcurrencyManager.getInstance().getStats().standard,
    rss: process.memoryUsage().rss, cacheEntries: store.size, at: performance.now() });
  const sampler = setInterval(() => process.send?.({ type: "sample", ...stats() }), 10);
  process.send({ type: "ready", port: running.port, ...stats() });
  process.on("message", async message => {
    if (message === "stats") process.send({ type: "stats", ...stats() });
    if (message === "close") {
      clearInterval(sampler);
      await running.close();
      process.disconnect();
    }
  });
} else {
  const scratch = await mkdtemp(join(tmpdir(), "copilotproxy-load-"));
  let activeUpstream = 0, peakUpstream = 0, hold = false, calls = 0;
  let phase = "startup";
  const upstreamPeaks = {};
  let child, timer;
  const samples = [], phases = [];
  // Fixture retains counts only, never the large histories or response bodies.
  const upstream = http.createServer(async (request, response) => {
    if (request.url === "/models") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "Load:Future", context_window: 32768,
        capabilities: { chat: true, tools: true, thinking: true },
        effort: { supported_levels: ["low"], default_level: "none" } }] }));
      return;
    }
    if (request.url !== "/chat/completions") { response.writeHead(404).end(); return; }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    calls++; activeUpstream++; peakUpstream = Math.max(peakUpstream, activeUpstream);
    upstreamPeaks[phase] = Math.max(upstreamPeaks[phase] ?? 0, activeUpstream);
    let released = false;
    const release = () => { if (!released) { released = true; activeUpstream--; } };
    response.once("finish", release);
    response.once("close", release);
    if (hold) return;
    const tool = body.messages.find(message => message.role === "tool")?.content;
    const marker = body.messages[0].content;
    const content = tool === undefined ? marker : `${marker}:${tool.length}:${tool === "x".repeat(262144)}`;
    await delay(20);
    if (response.destroyed) return;
    response.setHeader("content-type", "application/json");
    // Processing ends here; socket finish/close notification can lag receipt in
    // the proxy process and must not count completed replies as active work.
    release();
    response.end(JSON.stringify({ id: "load", object: "chat.completion", created: 1, model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content, reasoning_content: reasoning }, finish_reason: "stop" }],
      usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 } }));
  });
  const report = { fixture: "loopback HTTP, 20ms upstream; separate proxy process RSS", runtime: process.version, limits, phases };
  try {
    await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
    const fixtureUrl = `http://127.0.0.1:${upstream.address().port}`;
    const fixtureEnvPath = join(scratch, "fixture.env");
    await writeFile(fixtureEnvPath, "# Local benchmark; no user config\n");
    // Explicit allowlist prevents user credentials/config from reaching the worker.
    const env = Object.fromEntries(["SystemRoot", "PATH", "TEMP", "TMP", "ComSpec"].filter(key => process.env[key]).map(key => [key, process.env[key]]));
    Object.assign(env, { SNET_ENV_PATH: fixtureEnvPath, SERVER_HOST: "127.0.0.1", DEEPSEEK_BASE_URL: fixtureUrl,
      DEEPSEEK_API_KEY: "local-benchmark-fixture", MIMO_API_KEY: "", CONCURRENCY_STANDARD: "15",
      MAX_QUEUE_SIZE: "35", QUEUE_TIMEOUT_MS: "10000", REQUEST_TIMEOUT_MS: "15000", RETRY_MAX: "0", COMPRESSION_LEVEL: "off" });
    child = fork(fileURLToPath(import.meta.url), ["--worker"], { env, windowsHide: true, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = "";
    child.stderr.on("data", data => { stderr = (stderr + data).slice(-4000); });
    child.on("message", message => { if (message.type === "sample") samples.push(message); });
    const message = type => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(new Error(`Worker ${type} timeout: ${stderr}`)); }, 20000);
      const onMessage = data => { if (data.type === type) { cleanup(); resolve(data); } };
      const onExit = code => { cleanup(); reject(new Error(`Worker exited ${code}: ${stderr}`)); };
      function cleanup() { clearTimeout(timeout); child.off("message", onMessage); child.off("exit", onExit); }
      child.on("message", onMessage); child.once("exit", onExit);
    });
    const ready = await message("ready");
    const url = `http://127.0.0.1:${ready.port}/v1/chat/completions`;
    const stats = async () => { const pending = message("stats"); child.send("stats"); return pending; };
    const until = async predicate => {
      const start = performance.now();
      while (!await predicate()) { assert.ok(performance.now() - start < 3000, "state did not settle"); await delay(10); }
    };
    const request = async (index, large = false, signal) => {
      const marker = `request-${index}`;
      const messages = [{ role: "user", content: marker }];
      if (large) messages.push({ role: "assistant", content: null, tool_calls: [{ id: `call-${index}`, type: "function",
        function: { name: "load_tool", arguments: "{}" } }] }, { role: "tool", tool_call_id: `call-${index}`, content: "x".repeat(262144) });
      const start = performance.now();
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-session-id": `load-${index}` },
        body: JSON.stringify({ model, stream: false, messages, thinking: { type: "disabled" }, max_tokens: 128 }), signal });
      const ttfbMs = performance.now() - start;
      const data = await response.json();
      if (!response.ok) return { status: response.status, ttfbMs, totalMs: performance.now() - start };
      assert.equal(data.choices[0].message.content, large ? `${marker}:262144:true` : marker);
      assert.equal(data.choices[0].finish_reason, "stop");
      assert.equal(data.usage.total_tokens, 26);
      return { status: 200, ttfbMs, totalMs: performance.now() - start };
    };
    const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
    const workload = async (name, count, large = false) => {
      phase = name;
      const start = performance.now(), startSample = samples.length, results = [];
      let next = 0;
      await Promise.all(Array.from({ length: 50 }, async () => {
        while (next < count) results.push(await request(next++, large));
      }));
      const durationMs = performance.now() - start, observed = samples.slice(startSample);
      assert.equal(results.filter(result => result.status === 200).length, count);
      phases.push({ name, requests: count, concurrency: 50, correct: count, durationMs,
        ttfbP50Ms: percentile(results.map(result => result.ttfbMs), .5), ttfbP95Ms: percentile(results.map(result => result.ttfbMs), .95),
        p50Ms: percentile(results.map(result => result.totalMs), .5), p95Ms: percentile(results.map(result => result.totalMs), .95),
        throughputPerSecond: count * 1000 / durationMs, peakActive: Math.max(...observed.map(s => s.running)),
        peakQueued: Math.max(...observed.map(s => s.queued)), peakRssBytes: Math.max(...observed.map(s => s.rss)),
        endRssBytes: (await stats()).rss });
    };
    await workload("normal", 1000);
    await workload("large-tool-262144-characters", 100, true);
    // Saturation deliberately exceeds the finite queue: 15 running + 35 queued.
    hold = true;
    phase = "saturation-before-abort";
    const controllers = Array.from({ length: 50 }, () => new AbortController());
    const pending = controllers.map((controller, i) => request(i, false, controller.signal).catch(error => ({ aborted: error.name === "AbortError" })));
    await until(async () => { const s = await stats(); return s.running === 15 && s.queued === 35; });
    const beforeCalls = calls;
    const overflow = await request(10001);
    assert.equal(overflow.status, 503); assert.equal(calls, beforeCalls);
    const cancelStart = performance.now();
    phase = "abort-propagation";
    controllers.forEach(controller => controller.abort());
    const cancelled = await Promise.all(pending);
    assert.equal(cancelled.filter(result => result.aborted).length, 50);
    await until(async () => { const s = await stats(); return s.running === 0 && s.queued === 0 && activeUpstream === 0; });
    const releaseMs = performance.now() - cancelStart;
    assert.ok(releaseMs < 1000, `abort release ${releaseMs}ms exceeds 1 second`);
    report.saturation = { clients: 51, cancelledClients: 50, overflowStatus: overflow.status, noOverflowUpstreamCall: true, releaseMs, activeAfter: 0, queuedAfter: 0 };
    hold = false;
    // Three more waves expose retained-memory trend after the large-body burst.
    for (let wave = 0; wave < 3; wave++) await workload(`memory-wave-${wave + 1}`, 100);
    const retained = await stats();
    assert.ok(retained.cacheEntries > 0 && retained.cacheEntries <= Math.floor(limits.cacheBytes / (4096 + 128)));
    await delay(limits.cacheTtlMs + 50);
    assert.equal((await stats()).cacheEntries, 0);
    report.cache = { retainedEntries: retained.cacheEntries, byteBoundDerivedMaxEntries: Math.floor(limits.cacheBytes / (4096 + 128)), expiredEntries: 0 };
    report.peakActive = Math.max(...samples.map(s => s.running));
    report.peakQueued = Math.max(...samples.map(s => s.queued));
    report.peakRssBytes = Math.max(...samples.map(s => s.rss));
    report.peakUpstream = peakUpstream;
    report.upstreamPeaks = upstreamPeaks;
    // Cancellation reaches independent sockets asynchronously. Keep that
    // notification overlap visible, distinct from owned proxy leases.
    report.abortNetworkClosePeak = upstreamPeaks["abort-propagation"] ?? 0;
    assert.ok(report.peakActive <= limits.active);
    assert.ok(Object.entries(upstreamPeaks).filter(([name]) => name !== "abort-propagation")
      .every(([, peak]) => peak <= limits.active));
    assert.ok(report.peakQueued <= limits.queued);
    report.samples = samples;
    report.passed = true;
  } catch (error) {
    report.passed = false; report.error = error.stack; process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    if (child?.connected) { const exited = once(child, "exit"); child.send("close"); timer = setTimeout(() => child.kill(), 3000); await exited; clearTimeout(timer); }
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
    await rm(scratch, { recursive: true, force: true });
    console.log(JSON.stringify(report, null, 2));
  }
}
