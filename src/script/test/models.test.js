import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelRegistry } from "../src/model-registry.js";

function setup(overrides = {}) {
  let time = 0;
  const config = {
    baseUrlDeepSeek: "https://deepseek.test/v1", deepseekApiKey: "ds-fixture",
    baseUrlMiMo: "https://mimo.test/v1", mimoApiKey: "mimo-fixture",
    modelTtlMs: 300000, modelStaleTtlMs: 3600000, ...overrides,
  };
  const calls = [];
  const replies = {
    deepseek: [{ id: "future:version", name: "Future", object: "model", owned_by: "deepseek" }],
    mimo: [{ id: "mimo-next", name: "Next", object: "model", owned_by: "xiaomi" }],
  };
  const fetchImpl = async (url, init) => {
    const provider = url.includes("deepseek") ? "deepseek" : "mimo";
    calls.push({ provider, url, authorization: init.headers.Authorization });
    const reply = replies[provider];
    if (typeof reply === "function") return reply();
    if (reply instanceof Error) throw reply;
    return Response.json({ object: "list", data: reply });
  };
  return { config, calls, replies, tick: value => { time = value; }, registry: createModelRegistry(config, { fetchImpl, now: () => time }) };
}

test("discovers future IDs from both official endpoints and preserves opaque colons and case", async () => {
  const { registry, calls, replies } = setup();
  const models = await registry.list();
  assert.deepEqual(models.map(m => m.id), ["ds/future:version", "mimo/mimo-next"]);
  assert.deepEqual(calls.map(c => [c.url, c.authorization]), [
    ["https://deepseek.test/v1/models", "Bearer ds-fixture"],
    ["https://mimo.test/v1/models", "Bearer mimo-fixture"],
  ]);
  assert.equal(registry.resolve("ds/future:version:latest").apiModel, "future:version");
  assert.equal(registry.resolve("ds/future"), null);
  assert.equal(registry.resolve("DS/FUTURE:VERSION"), null);
  replies.mimo = [{ id: "New:ID", object: "model", owned_by: "xiaomi" }];
  await registry.refresh();
  assert.equal(registry.resolve("mimo/New:ID").apiModel, "New:ID");
  assert.equal(registry.resolve("mimo/mimo-next"), null);
  assert.equal(registry.resolve("Next"), null);
  assert.deepEqual(calls.map(c => c.provider), ["deepseek", "mimo", "deepseek", "mimo"]);
  assert.equal(registry.status().providers.deepseek.count, 1);
  assert.equal(registry.status().providers.mimo.count, 1);
});

test("normalizes authoritative metadata and leaves identity-only MiMo capabilities unknown", async () => {
  const { registry, replies } = setup();
  replies.deepseek = [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", object: "model", owned_by: "deepseek",
    context_window: 1048576, max_output_tokens: 393216, input_modalities: ["text", "image"], output_modalities: ["text"],
    effort: { supported_levels: ["low", "high", "max"], default_level: "high" } }];
  replies.mimo = [{ id: "mimo-v2.6-pro", object: "model", owned_by: "xiaomi" }, { id: "mimo-v2.5-asr", object: "model", owned_by: "xiaomi" }];
  await registry.list();
  const ds = registry.resolve("ds/deepseek-flash");
  assert.equal(ds.name, "DeepSeek-V4.1-Flash");
  assert.equal(ds.contextLength, 1048576);
  assert.equal(ds.maxOutputTokens, 393216);
  assert.deepEqual(ds.inputModalities, ["text", "image"]);
  assert.deepEqual(ds.outputModalities, ["text"]);
  assert.deepEqual(ds.thinking, { values: ["low", "high", "max"], default: "high" });
  assert.deepEqual(ds.capabilities, { chat: null, completion: null, tools: null, vision: true, thinking: true });
  for (const id of ["mimo/mimo-v2.6-pro", "mimo/mimo-v2.5-asr"]) {
    const model = registry.resolve(id);
    assert.equal(model.contextLength, null);
    assert.equal(model.maxOutputTokens, null);
    assert.equal(model.inputModalities, null);
    assert.equal(model.outputModalities, null);
    assert.equal(model.supportedRoles, null);
    assert.deepEqual(model.thinking, { values: null, default: null });
    assert.deepEqual(model.capabilities, { chat: null, completion: null, tools: null, vision: null, thinking: null });
  }
});

test("accepts richer capability metadata without asserting unsupported roles or invented limits", async () => {
  const { registry, replies } = setup();
  replies.mimo = [{ id: "future-audio", context_window: 8192, max_output_tokens: 2048,
    input_modalities: ["audio"], output_modalities: ["text"], supported_roles: ["user", "assistant"],
    capabilities: { chat: false, tools: false, completion: true },
    effort: { supported_levels: ["enabled", "disabled"], default_level: "disabled" } }];
  await registry.list();
  const model = registry.resolve("mimo/future-audio");
  assert.deepEqual(model.supportedRoles, ["user", "assistant"]);
  assert.equal(model.contextLength, 8192);
  assert.equal(model.maxOutputTokens, 2048);
  assert.deepEqual(model.capabilities, { chat: false, completion: true, tools: false, vision: false, thinking: true });
});

test("normalizes valid context_length metadata with context_window taking precedence", async () => {
  const { registry, replies } = setup();
  replies.deepseek = [
    { id: "length-only", context_length: 8192 },
    { id: "both", context_window: 16384, context_length: 8192 },
    { id: "invalid-window", context_window: 0, context_length: 4096 },
    { id: "fractional-window", context_window: 1.5, context_length: 2048 },
    { id: "invalid-length", context_length: -1 },
    { id: "fractional-length", context_length: 2.5 },
    { id: "string-length", context_length: "8192" },
    { id: "unsafe-length", context_length: 9007199254740992 },
    { id: "missing" },
  ];
  const models = (await registry.list()).filter(model => model.provider === "deepseek");
  assert.deepEqual(models.map(model => [model.apiModel, model.contextLength]), [
    ["length-only", 8192], ["both", 16384], ["invalid-window", 4096], ["fractional-window", 2048],
    ["invalid-length", null], ["fractional-length", null], ["string-length", null], ["unsafe-length", null], ["missing", null],
  ]);
});

test("deduplicates repeated IDs and rejects ambiguous name and raw-ID aliases", async () => {
  const { registry, replies } = setup();
  replies.deepseek = [{ id: "same", name: "Shared" }, { id: "same", name: "Shared" }, { id: "other", name: "Shared" }];
  replies.mimo = [{ id: "same", name: "Shared" }];
  assert.equal((await registry.list()).length, 3);
  assert.equal(registry.resolve("Shared"), null);
  assert.equal(registry.resolve("same"), null);
  assert.equal(registry.resolve("other").id, "ds/other");
  assert.equal(registry.resolve("ds/same").apiModel, "same");
});

test("exact discovered IDs take precedence over the compatibility latest suffix", async () => {
  const { registry, replies } = setup();
  replies.deepseek = [{ id: "x" }, { id: "x:latest" }, { id: "x:other" }];
  await registry.list();
  assert.equal(registry.resolve("ds/x:latest").apiModel, "x:latest");
  assert.equal(registry.resolve("x:latest").apiModel, "x:latest");
  assert.equal(registry.resolve("ds/x:latest:latest").apiModel, "x:latest");
  assert.equal(registry.resolve("ds/x:other").apiModel, "x:other");
  assert.equal(registry.resolve("ds/x:missing"), null);
});

test("canonical latest aliases win over other models' colliding display names", async () => {
  const { registry, replies } = setup();
  replies.deepseek = [{ id: "x", name: "Shared" }];
  replies.mimo = [{ id: "y", name: "ds/x" }, { id: "z", name: "Shared" }];
  await registry.list();
  assert.equal(registry.resolve("ds/x").apiModel, "x");
  assert.equal(registry.resolve("ds/x:latest")?.apiModel, "x");
  assert.equal(registry.resolve("Shared:latest"), null);
});

test("missing keys disable only that provider without fetching", async () => {
  const { registry, calls, config } = setup({ deepseekApiKey: "", mimoApiKey: "" });
  assert.deepEqual(await registry.list(), []);
  assert.equal(calls.length, 0);
  config.mimoApiKey = "enabled-fixture";
  assert.deepEqual((await registry.list()).map(m => m.id), ["mimo/mimo-next"]);
  assert.equal(calls.length, 1);
  assert.equal(registry.status().providers.deepseek.state, "disabled");
});

test("refreshes at the five minute TTL and replaces removed IDs and aliases", async () => {
  const { registry, calls, replies, tick } = setup();
  await registry.list();
  tick(299999);
  await registry.list();
  assert.equal(calls.length, 2);
  replies.deepseek = [];
  tick(300000);
  assert.deepEqual((await registry.list()).map(m => m.id), ["mimo/mimo-next"]);
  assert.equal(calls.length, 4);
  assert.equal(registry.resolve("Future"), null);
  assert.equal(registry.resolve("ds/future:version"), null);
  assert.equal(registry.status().providers.deepseek.count, 0);
});

test("keeps only the failed provider stale and expires its last success at one hour", async () => {
  const { registry, replies, tick, calls } = setup();
  await registry.list();
  replies.deepseek = new Error("temporary network failure");
  replies.mimo = [{ id: "replacement" }];
  tick(300000);
  const models = await registry.list();
  assert.deepEqual(models.map(m => [m.id, m.stale]), [["ds/future:version", true], ["mimo/replacement", false]]);
  assert.equal(registry.status().providers.deepseek.state, "stale");
  assert.equal(registry.status().providers.mimo.state, "fresh");
  tick(3599999);
  assert.ok(registry.resolve("ds/future:version"));
  tick(3600000);
  assert.equal(registry.resolve("ds/future:version"), null);
  assert.equal(registry.status().providers.deepseek.count, 0);
  assert.equal(calls.length, 4);
});

for (const code of [503, 401, 403]) test(`${code} backs off ordinary lists for five seconds while explicit refresh bypasses the cooldown`, async () => {
  const { registry, replies, calls, tick } = setup();
  await registry.list();
  replies.deepseek = replies.mimo = () => new Response("fixture failure", { status: code });
  await registry.refresh();
  const expectedIds = code === 503 ? ["ds/future:version", "mimo/mimo-next"] : [];
  assert.deepEqual((await registry.list()).map(model => model.id), expectedIds);
  await registry.list();
  assert.equal(calls.length, 4);
  assert.equal(registry.status().providers.deepseek.state, code === 503 ? "stale" : "error");
  assert.equal(registry.status().providers.mimo.state, code === 503 ? "stale" : "error");
  tick(4999);
  await registry.list();
  assert.equal(calls.length, 4);
  await registry.refresh();
  assert.equal(calls.length, 6);
  tick(5000);
  await registry.list();
  assert.equal(calls.length, 6);
  replies.deepseek = [{ id: "recovered-ds" }];
  replies.mimo = [{ id: "recovered-mimo" }];
  tick(9999);
  assert.deepEqual((await registry.list()).map(model => [model.id, model.stale]), [["ds/recovered-ds", false], ["mimo/recovered-mimo", false]]);
  assert.equal(calls.length, 8);
  await registry.list();
  assert.equal(calls.length, 8);
  assert.equal(registry.status().providers.deepseek.error, null);
  assert.equal(registry.status().providers.mimo.error, null);
});

test("an initially failing catalog backs off without a previous successful result", async () => {
  const { registry, replies, calls, tick } = setup();
  replies.deepseek = replies.mimo = () => new Response("unavailable", { status: 503 });
  assert.deepEqual(await registry.list(), []);
  await registry.list();
  assert.equal(calls.length, 2);
  tick(5000);
  await registry.list();
  assert.equal(calls.length, 4);
});

test("credential and endpoint rotations bypass only their provider's failure cooldown", async () => {
  const { registry, replies, config, calls } = setup();
  await registry.list();
  replies.deepseek = replies.mimo = new Error("offline");
  await registry.refresh();
  config.deepseekApiKey = "rotated-fixture";
  assert.equal(registry.resolve("Future"), null);
  assert.ok(registry.resolve("Next"));
  replies.deepseek = [{ id: "rotated-ds" }];
  assert.deepEqual((await registry.list()).map(model => model.id), ["ds/rotated-ds", "mimo/mimo-next"]);
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1).authorization, "Bearer rotated-fixture");
  config.baseUrlMiMo = "https://mimo-changed.test/v1";
  assert.equal(registry.resolve("Next"), null);
  replies.mimo = [{ id: "rotated-mimo" }];
  assert.deepEqual((await registry.list()).map(model => model.id), ["ds/rotated-ds", "mimo/rotated-mimo"]);
  assert.equal(calls.length, 6);
  assert.equal(calls.at(-1).url, "https://mimo-changed.test/v1/models");
});

for (const code of [401, 403]) test(`${code} immediately invalidates previous success without affecting the other provider`, async () => {
  const { registry, replies } = setup();
  await registry.list();
  replies.deepseek = () => new Response("private upstream error", { status: code });
  assert.deepEqual((await registry.refresh()).map(m => m.id), ["mimo/mimo-next"]);
  assert.equal(registry.resolve("Future"), null);
  assert.equal(registry.status().providers.deepseek.state, "error");
  assert.equal(registry.status().providers.deepseek.error, `HTTP ${code}`);
  assert.ok(!JSON.stringify(registry.status()).includes("fixture"));
});

test("credential or endpoint changes synchronously invalidate only their old catalog", async () => {
  const { registry, config, replies, calls } = setup();
  await registry.list();
  config.deepseekApiKey = "new-fixture";
  assert.equal(registry.resolve("Future"), null);
  assert.ok(registry.resolve("Next"));
  replies.deepseek = new Error("offline");
  await registry.list();
  assert.equal(calls.length, 3);
  assert.equal(registry.resolve("Future"), null);
  config.baseUrlMiMo = "https://mimo-changed.test/v1";
  assert.equal(registry.resolve("Next"), null);
  await registry.list();
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).url, "https://mimo-changed.test/v1/models");
});

test("concurrent startup and forced refreshes fetch providers in parallel only once", async () => {
  const { registry, replies, calls } = setup();
  let releaseDs, releaseMiMo;
  replies.deepseek = () => new Promise(resolve => { releaseDs = resolve; });
  replies.mimo = () => new Promise(resolve => { releaseMiMo = resolve; });
  const first = registry.list();
  const second = registry.list({ force: true });
  const third = registry.refresh();
  assert.equal(calls.length, 2);
  releaseDs(Response.json({ data: [{ id: "parallel-ds" }] }));
  await Promise.resolve();
  assert.equal(registry.resolve("ds/parallel-ds"), null);
  releaseMiMo(Response.json({ data: [{ id: "parallel-mimo" }] }));
  const lists = await Promise.all([first, second, third]);
  assert.deepEqual(lists.map(l => l.map(m => m.id)), Array(3).fill(["ds/parallel-ds", "mimo/parallel-mimo"]));
  assert.equal(calls.length, 2);
});

test("an in-flight response for old credentials cannot repopulate the catalog", async () => {
  const { registry, config, replies } = setup();
  let release;
  replies.deepseek = () => new Promise(resolve => { release = resolve; });
  const pending = registry.list();
  config.deepseekApiKey = "rotated-fixture";
  assert.equal(registry.resolve("Future"), null);
  release(Response.json({ data: [{ id: "old-credential-model" }] }));
  await pending;
  assert.equal(registry.resolve("ds/old-credential-model"), null);
  replies.deepseek = [{ id: "new-credential-model" }];
  await registry.list();
  assert.ok(registry.resolve("ds/new-credential-model"));
});

test("auth rejection removes stale credentials before the other provider finishes", async () => {
  const { registry, replies } = setup();
  await registry.list();
  let release;
  replies.deepseek = () => new Response("denied", { status: 401 });
  replies.mimo = () => new Promise(resolve => { release = resolve; });
  const pending = registry.refresh();
  await new Promise(setImmediate);
  assert.equal(registry.resolve("Future"), null);
  assert.ok(registry.resolve("Next"));
  release(Response.json({ data: [{ id: "new-mimo" }] }));
  await pending;
});

test("a list waiting during credential rotation loads the new catalog before returning", async () => {
  const { registry, replies, config, calls } = setup();
  let release;
  replies.deepseek = () => new Promise(resolve => { release = resolve; });
  const old = registry.list();
  config.deepseekApiKey = "rotated-fixture";
  const updated = registry.list();
  replies.deepseek = [{ id: "rotated" }];
  release(Response.json({ data: [{ id: "retired" }] }));
  await old;
  assert.deepEqual((await updated).map(m => m.id), ["ds/rotated", "mimo/mimo-next"]);
  assert.equal(calls.length, 3);
  assert.equal(calls.at(-1).authorization, "Bearer rotated-fixture");
});

test("malformed catalogs preserve the last successful result instead of silently deleting models", async () => {
  const { registry, replies } = setup();
  await registry.list();
  replies.deepseek = () => Response.json({ error: "missing data" });
  await registry.refresh();
  assert.equal(registry.resolve("Future").stale, true);
  replies.deepseek = [{ id: "valid" }, { name: "missing id" }];
  await registry.refresh();
  assert.equal(registry.resolve("Future").stale, true);
});

test("legacy clients and model exports share one startup catalog without fake models or metadata", t => {
  const cwd = mkdtempSync(join(tmpdir(), "proxy-models-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const entry = new URL("../src/snet-handle.js", import.meta.url).href;
  const dsEntry = new URL("../src/deepseek-client.js", import.meta.url).href;
  const mimoEntry = new URL("../src/mimo-client.js", import.meta.url).href;
  const registryEntry = new URL("../src/model-registry.js", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    let calls = 0;
    globalThis.fetch = async url => {
      calls++;
      if (url === "https://deepseek.test/models") return Response.json({ data: [{ id: "future:v9", name: "Future DS", context_window: 12345, effort: { supported_levels: ["high", "max"], default_level: "high" } }] });
      if (url === "https://mimo.test/v1/models") return Response.json({ data: [{ id: "future-audio", name: "Future MiMo" }] });
      throw new Error("Unexpected catalog endpoint");
    };
    const legacy = await import(${JSON.stringify(entry)});
    const ds = await import(${JSON.stringify(dsEntry)});
    const mimo = await import(${JSON.stringify(mimoEntry)});
    const { modelRegistry } = await import(${JSON.stringify(registryEntry)});
    const initial = await legacy.initModels();
    await legacy.bgFetchDone();
    assert.deepEqual(initial.map(m => m.model), ["ds/future:v9", "mimo/future-audio"]);
    assert.equal(calls, 2);
    const [dsModels, mimoModels, all] = await Promise.all([ds.getDeepSeekModels(), mimo.getMiMoModels(), legacy.getModels()]);
    assert.equal(calls, 2);
    assert.equal(dsModels[0], modelRegistry.resolve("ds/future:v9"));
    assert.equal(mimoModels[0], modelRegistry.resolve("mimo/future-audio"));
    assert.equal(all[0], legacy.resolveModel("ds/future:v9:latest"));
    assert.equal(legacy.resolveModel("ds/future"), null);
    assert.equal(legacy.isKnownModel("ds/future:v9"), true);
    assert.equal(legacy.isKnownModel("(deepseek)"), false);
    assert.equal(legacy.isDeepSeekModel("future:v9"), true);
    assert.equal(legacy.isMiMoModel("future-audio"), true);
    assert.equal(legacy.isDeepSeekModel("deepseek-made-up"), false);
    assert.equal(legacy.isMiMoModel("mimo/made-up"), false);
    const metadata = legacy.resolveModelMetadata("ds/future:v9");
    assert.equal(metadata.context_length, 12345);
    assert.deepEqual(legacy.getThinkingModes("ds/future:v9"), ["high", "max"]);
    assert.equal(legacy.resolveModelMetadata("mimo/future-audio").context_length, null);
    assert.deepEqual(legacy.resolveModelMetadata("mimo/future-audio").capabilities, []);
    assert.equal(legacy.resolveModelMetadata("mimo/future-audio").descriptor, mimoModels[0]);
    await legacy.refreshModels();
    assert.equal(calls, 4);
  `], { cwd, env: { ...process.env, SNET_ENV_PATH: "", DEEPSEEK_API_KEY: "ds-fixture", MIMO_API_KEY: "mimo-fixture", DEEPSEEK_BASE_URL: "https://deepseek.test", MIMO_BASE_URL: "https://mimo.test/v1" }, encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
