import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { getRuntime, loadConfig } from "../src/config.js";

function envFile(t, content) {
  const dir = mkdtempSync(join(tmpdir(), "proxy config "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "proxy settings.env");
  writeFileSync(path, content);
  return path;
}

test("loads a quoted UTF-8 env file from a path containing spaces", t => {
  const path = envFile(t, '\uFEFFSERVER_PORT=18080\nDEEPSEEK_API_KEY="fixture key"\nSNET_LANGUAGE=en\n');
  const config = loadConfig({ env: {}, envPath: path });
  assert.equal(config.port, 18080);
  assert.equal(config.deepseekApiKey, "fixture key");
  assert.equal(config.language, "en");
  assert.ok(!("defaultModel" in config));
});

test("explicit environment values take precedence over the file, including empty keys", t => {
  const path = envFile(t, "SERVER_PORT=18080\nDEEPSEEK_API_KEY=file-key\n");
  const env = { SERVER_PORT: "18081", DEEPSEEK_API_KEY: "" };
  const config = loadConfig({ env, envPath: path });
  assert.equal(config.port, 18081);
  assert.equal(config.deepseekApiKey, "");
  assert.equal(env.SERVER_PORT, "18081");
});

test("blank env file selectors load the implicit cwd file", t => {
  const configUrl = new URL("../src/config.js", import.meta.url).href;
  runModule(t, `
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    const { loadConfig } = await import(${JSON.stringify(configUrl)});
    writeFileSync(".env", "SERVER_PORT=18080\\n");
    for (const selector of ["", "   "]) {
      assert.equal(loadConfig({ env: { SNET_ENV_PATH: selector } }).port, 18080);
      assert.equal(loadConfig({ env: {}, envPath: selector }).port, 18080);
    }
  `, "", true);
});

test("nonempty explicit missing env paths fail instead of using defaults", t => {
  const missing = join(dirname(envFile(t, "")), "missing.env");
  assert.throws(() => loadConfig({ env: {}, envPath: missing }), { code: "ENOENT" });
  assert.throws(() => loadConfig({ env: { SNET_ENV_PATH: missing } }), { code: "ENOENT" });
});

test("blank values use defaults and no fixed model is exposed", t => {
  const config = loadConfig({ env: { SERVER_HOST: " ", SERVER_PORT: "", DEFAULT_TEMPERATURE: "", DEFAULT_MODEL: "legacy-model" }, envPath: envFile(t, "") });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 11434);
  assert.equal(config.defaultTemperature, null);
  assert.equal(config.compressionLevel, "off");
  assert.equal(config.modelTtlMs, 300000);
  assert.equal(config.modelStaleTtlMs, 3600000);
  assert.ok(!("defaultModel" in config));
});

test("rejects malformed, nonfinite, fractional, and out-of-range numeric settings", t => {
  const envPath = envFile(t, "");
  for (const value of ["abc", "18080oops", "NaN", "Infinity", "1.5", "0", "-1", "65536"]) {
    assert.throws(() => loadConfig({ env: { SERVER_PORT: value }, envPath }), /SERVER_PORT/);
  }
  for (const key of ["MAX_REQUEST_BODY_BYTES", "MAX_UPSTREAM_RESPONSE_BYTES", "REQUEST_TIMEOUT_MS", "THINKING_TIMEOUT_MS", "QUEUE_TIMEOUT_MS", "CONCURRENCY_STANDARD", "MODEL_TTL_MS"]) {
    assert.throws(() => loadConfig({ env: { [key]: "bad" }, envPath }), new RegExp(key));
  }
  assert.throws(() => loadConfig({ env: { RETRY_MAX: "-1" }, envPath }), /RETRY_MAX/);
  assert.throws(() => loadConfig({ env: { DEFAULT_TEMPERATURE: "1,5" }, envPath }), /DEFAULT_TEMPERATURE/);
  assert.throws(() => loadConfig({ env: { MODEL_STALE_TTL_MS: "3600001" }, envPath }), /MODEL_STALE_TTL_MS/);
  const config = loadConfig({ env: { RETRY_MAX: "0", MAX_QUEUE_SIZE: "0", DEFAULT_TEMPERATURE: "0" }, envPath });
  assert.equal(config.maxRetries, 0);
  assert.equal(config.maxQueueSize, 0);
  assert.equal(config.defaultTemperature, 0);
});

test("keeps independent provider settings and configured execution limits", t => {
  const config = loadConfig({ env: {
    DEEPSEEK_BASE_URL: "http://127.0.0.1:18082/v1/", DEEPSEEK_API_KEY: "ds-fixture",
    MIMO_BASE_URL: "http://127.0.0.1:18083/v1/", MIMO_API_KEY: "mimo-fixture",
    MAX_REQUEST_BODY_BYTES: "1024", MAX_UPSTREAM_RESPONSE_BYTES: "4096",
    REQUEST_TIMEOUT_MS: "5000", THINKING_TIMEOUT_MS: "6000", RETRY_MAX: "2",
    RETRY_BASE_DELAY_MS: "20", MAX_QUEUE_SIZE: "8", QUEUE_TIMEOUT_MS: "1000",
    CONCURRENCY_STANDARD: "3", CONCURRENCY_THINKING: "1", COMPRESSION_LEVEL: "lite",
  }, envPath: envFile(t, "") });
  assert.equal(config.baseUrlDeepSeek, "http://127.0.0.1:18082/v1");
  assert.equal(config.baseUrlMiMo, "http://127.0.0.1:18083/v1");
  assert.equal(config.deepseekApiKey, "ds-fixture");
  assert.equal(config.mimoApiKey, "mimo-fixture");
  assert.equal(config.maxRequestBodyBytes, 1024);
  assert.equal(config.maxUpstreamResponseBytes, 4096);
  assert.equal(config.requestTimeoutMs, 5000);
  assert.equal(config.thinkingTimeoutMs, 6000);
  assert.equal(config.maxRetries, 2);
  assert.equal(config.retryBaseDelayMs, 20);
  assert.equal(config.maxQueueSize, 8);
  assert.equal(config.queueTimeoutMs, 1000);
  assert.equal(config.standardConcurrency, 3);
  assert.equal(config.thinkingConcurrency, 1);
  assert.equal(config.compressionLevel, "lite");
});

function runModule(t, source, content = "", isolatedCwd = false) {
  const path = envFile(t, content);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SERVER_|SNET_|DEEPSEEK_|MIMO_|MODEL_|DEFAULT_|CONCURRENCY_|RETRY_|MAX_|QUEUE_|REQUEST_TIMEOUT|THINKING_TIMEOUT|COMPRESSION_)/.test(key)));
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    cwd: isolatedCwd ? dirname(path) : fileURLToPath(new URL("..", import.meta.url)),
    env: { ...env, SNET_ENV_PATH: path }, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
}

test("loads configuration before legacy module initialization without upstream calls", t => {
  runModule(t, `
    import assert from "node:assert/strict";
    globalThis.fetch = () => { throw new Error("Unexpected upstream call"); };
    const { config } = await import("./src/snet-handle.js");
    const { getLanguage } = await import("./src/i18n.js");
    assert.equal(config.port, 18080);
    assert.equal(config.host, "127.0.0.2");
    assert.equal(getLanguage(), "en");
    process.env.DEEPSEEK_API_KEY = "updated-fixture";
    const { config: startupConfig } = await import("./src/polyfill.js");
    assert.equal(config, startupConfig);
    assert.equal(config.deepseekApiKey, "startup-fixture");
    process.exit(0);
  `, "SERVER_PORT=18080\nSERVER_HOST=127.0.0.2\nSNET_LANGUAGE=en\nDEEPSEEK_API_KEY=startup-fixture\n");
});

test("polyfill preserves a real Bun object and its serve function", t => {
  runModule(t, `
    import assert from "node:assert/strict";
    const bun = { env: process.env, serve() {} };
    globalThis.Bun = bun;
    const serve = Bun.serve;
    await import("./src/polyfill.js");
    const { getRuntime } = await import("./src/config.js");
    assert.equal(Bun, bun);
    assert.equal(Bun.serve, serve);
    assert.equal(getRuntime(), "bun");
  `);
});

test("the Node environment bridge does not identify Node as Bun", t => {
  assert.equal(getRuntime(), "node");
  runModule(t, `
    import assert from "node:assert/strict";
    await import("./src/polyfill.js");
    const { getRuntime } = await import("./src/config.js");
    assert.equal(getRuntime(), "node");
    assert.equal(Bun.env, process.env);
  `);
});

test("server startup uses the loaded config and preserves native Bun serving", t => {
  const serverUrl = new URL("../src/server.js", import.meta.url).href;
  runModule(t, `
    import assert from "node:assert/strict";
    import { existsSync } from "node:fs";
    import { createServer } from "node:net";
    const probe = createServer();
    await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    process.env.SERVER_PORT = String(port);
    globalThis.fetch = () => { throw new Error("Unexpected upstream call"); };
    const bun = { env: process.env, serve(options) {
      assert.equal(globalThis.Bun, bun);
      assert.equal(options.port, port);
      assert.equal(options.hostname, "127.0.0.1");
      assert.equal(existsSync(".env"), false);
      process.exit(0);
    } };
    Object.defineProperty(globalThis, "Bun", {
      get: () => bun,
      set: () => { process.stderr.write("Server overwrote native Bun\\n"); process.exit(22); },
    });
    await import(${JSON.stringify(serverUrl)});
  `, "SERVER_HOST=127.0.0.1\n", true);
});

test("request logging is captured once with its enabled default and false override", t => {
  const envPath = envFile(t, "REQUEST_LOG=false\n");
  const env = {};
  const captured = loadConfig({ env, envPath });
  env.REQUEST_LOG = "true";
  assert.equal(captured.requestLog, false);
  assert.equal(loadConfig({ env: { REQUEST_LOG: "true" }, envPath }).requestLog, true);
  assert.equal(loadConfig({ env: {}, envPath: envFile(t, "") }).requestLog, true);
});
