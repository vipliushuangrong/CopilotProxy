import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { existsSync } from "node:fs";
import { upstreamFixture, jsonReply } from "./fixtures/upstream.js";

async function openPort() {
  const server = http.createServer();
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function start(executable, port, base, extraEnv = {}) {
  const child = spawn(executable, ["src/server.js"], { cwd: fileURLToPath(new URL("..", import.meta.url)), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
      SERVER_HOST: "127.0.0.1", SERVER_PORT: String(port), DEEPSEEK_BASE_URL: base, DEEPSEEK_API_KEY: "fixture",
      MIMO_API_KEY: "", RETRY_MAX: "0", NO_COLOR: "1", ...extraEnv } });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  child.result = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal, output })));
  return child;
}
async function ready(url, child) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && child.exitCode === null) {
    try { if ((await fetch(url + "/health", { signal: AbortSignal.timeout(100) })).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("server did not start: " + JSON.stringify(await Promise.race([child.result, Promise.resolve("still running")])));
}

for (const [runtime, executable] of [["Node", process.execPath], ["Bun", "D:/codex/.tmp/runtimes/bun-1.4.3/bun-windows-x64/bun.exe"]]) {
  test(`${runtime} actual startup uses unified HTTP and clean local stop`, { skip: !existsSync(executable), timeout: 10000 }, async t => {
    const upstream = await upstreamFixture((body, res) => { if (body.messages[0].content !== "hang") jsonReply(res); }); t.after(upstream.close);
    const port = await openPort(), url = `http://127.0.0.1:${port}`;
    const child = start(executable, port, upstream.url); t.after(() => { if (child.exitCode === null) child.kill(); });
    await ready(url, child);
    const response = await fetch(url + "/api/chat", { method: "POST", body: JSON.stringify({ model: "ds/Future:Case", messages: [{ role: "user", content: "x" }], stream: false }) });
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.equal((await response.json()).message.thinking, "reason");
    const controller = new AbortController();
    const hanging = fetch(url + "/api/chat", { method: "POST", signal: controller.signal,
      body: JSON.stringify({ model: "ds/Future:Case", messages: [{ role: "user", content: "hang" }] }) }).catch(error => error);
    const queuedAt = Date.now();
    while (upstream.calls.length < 2 && Date.now() - queuedAt < 1000) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(upstream.calls.length, 2);
    controller.abort(); await hanging;
    let released = false;
    const abortedAt = Date.now();
    while (Date.now() - abortedAt < 900) {
      const stats = await (await fetch(url + "/api/stats")).json();
      if (stats.active_requests === 0 && stats.concurrency.thinking.running === 0 && stats.concurrency.standard.running === 0) { released = true; break; }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(released, true, "actual runtime must release upstream on pre-response disconnect within one second");
    assert.equal((await fetch(url + "/stop")).status, 200);
    const result = await child.result;
    assert.equal(result.code, 0, result.output);
  });
}

test("occupied listener fails explicitly without killing its owner", { timeout: 10000 }, async t => {
  const owner = http.createServer((_, res) => res.end("owner")); owner.listen(0, "127.0.0.1"); await once(owner, "listening");
  t.after(() => new Promise(resolve => { owner.close(resolve); owner.closeAllConnections(); }));
  const upstream = await upstreamFixture((_, res) => jsonReply(res)); t.after(upstream.close);
  const port = owner.address().port;
  const child = start(process.execPath, port, upstream.url); t.after(() => { if (child.exitCode === null) child.kill(); });
  const result = await child.result;
  assert.notEqual(result.code, 0);
  assert.match(result.output, /EADDRINUSE/);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), "owner");
});

for (const enabled of [false, true]) test(`actual startup REQUEST_LOG=${enabled} controls request metadata and retains errors`, { timeout: 10000 }, async t => {
  const upstream = await upstreamFixture((body, res) => jsonReply(res)); t.after(upstream.close);
  const port = await openPort(), url = `http://127.0.0.1:${port}`;
  const child = start(process.execPath, port, upstream.url, { REQUEST_LOG: String(enabled) });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await ready(url, child);
  const response = await fetch(url + "/api/chat", { method: "POST", body: JSON.stringify({ model: "ds/Future:Case", messages: [{ role: "user", content: "x" }], stream: false }) });
  assert.equal(response.status, 200); await response.text();
  await fetch(url + "/stop");
  const result = await child.result;
  assert.equal(result.code, 0, result.output);
  assert.equal(/\[response\]/.test(result.output), enabled, result.output);
  const owner = http.createServer(); owner.listen(port, "127.0.0.1"); await once(owner, "listening");
  t.after(() => new Promise(resolve => owner.close(resolve)));
  const collision = start(process.execPath, port, upstream.url, { REQUEST_LOG: String(enabled) });
  const failed = await collision.result;
  assert.notEqual(failed.code, 0);
  assert.match(failed.output, /startup failed: EADDRINUSE/);
});
