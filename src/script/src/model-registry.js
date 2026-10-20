import { config } from "./polyfill.js";

/**
 * @typedef {Object} ModelDescriptor
 * @property {string} id Provider-prefixed opaque official ID.
 * @property {string} model Same ID for legacy list consumers.
 * @property {string} apiModel Exact official ID sent upstream.
 * @property {"deepseek"|"mimo"} provider
 * @property {string} name Official name, or the official ID when absent.
 * @property {number|null} contextLength
 * @property {number|null} maxOutputTokens
 * @property {string[]|null} inputModalities
 * @property {string[]|null} outputModalities
 * @property {string[]|null} supportedRoles
 * @property {{values: string[]|null, default: string|null}} thinking
 * @property {{chat: boolean|null, completion: boolean|null, tools: boolean|null, vision: boolean|null, thinking: boolean|null}} capabilities
 * @property {number} fetchedAt Milliseconds since epoch.
 * @property {boolean} stale
 */

const providers = [
  { name: "deepseek", prefix: "ds", base: "baseUrlDeepSeek", key: "deepseekApiKey" },
  { name: "mimo", prefix: "mimo", base: "baseUrlMiMo", key: "mimoApiKey" },
];
const FAILURE_COOLDOWN_MS = 5000;
const strings = value => Array.isArray(value) && value.every(v => typeof v === "string") ? Object.freeze([...value]) : null;
const limit = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const boolean = value => typeof value === "boolean" ? value : null;

function describe(model, provider, fetchedAt) {
  const inputModalities = strings(model.input_modalities);
  const values = strings(model.effort?.supported_levels);
  const reported = model.capabilities;
  return Object.freeze({
    id: `${provider.prefix}/${model.id}`, model: `${provider.prefix}/${model.id}`, apiModel: model.id, provider: provider.name,
    name: typeof model.name === "string" && model.name ? model.name : model.id,
    contextLength: limit(model.context_window) ?? limit(model.context_length), maxOutputTokens: limit(model.max_output_tokens),
    inputModalities, outputModalities: strings(model.output_modalities), supportedRoles: strings(model.supported_roles),
    thinking: Object.freeze({ values, default: typeof model.effort?.default_level === "string" ? model.effort.default_level : null }),
    capabilities: Object.freeze({
      chat: boolean(reported?.chat), completion: boolean(reported?.completion), tools: boolean(reported?.tools),
      vision: boolean(reported?.vision) ?? (inputModalities ? inputModalities.includes("image") : null),
      thinking: boolean(reported?.thinking) ?? (values ? values.length > 0 : null),
    }),
    fetchedAt, stale: false,
  });
}

/** One catalog per endpoint/credential pair; no persistent cache or model allowlist. */
export function createModelRegistry(config, { fetchImpl = fetch, now = Date.now } = {}) {
  const states = new Map();
  let pending = null;
  let pendingStates = null;

  function synchronize() {
    for (const provider of providers) {
      const base = config[provider.base].replace(/\/+$/, "");
      const key = config[provider.key] || "";
      const old = states.get(provider.name);
      if (!old || old.base !== base || old.key !== key) {
        states.set(provider.name, { provider, base, key, models: [], fetchedAt: null, error: null, retryAt: 0 });
      }
    }
  }

  function snapshot() {
    synchronize();
    const models = [];
    for (const state of states.values()) {
      if (state.fetchedAt === null) continue;
      const age = now() - state.fetchedAt;
      if (age >= config.modelStaleTtlMs) {
        state.models = [];
        continue;
      }
      const stale = state.error !== null || age >= config.modelTtlMs;
      state.models = state.models.map(model => model.stale === stale ? model : Object.freeze({ ...model, stale }));
      models.push(...state.models);
    }
    return models;
  }

  async function fetchProvider(state) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    timer.unref?.();
    try {
      const response = await fetchImpl(`${state.base}/models`, {
        headers: { Authorization: `Bearer ${state.key}` }, signal: controller.signal,
      });
      if (!response.ok) {
        const error = `HTTP ${response.status}`;
        const invalidate = response.status === 401 || response.status === 403;
        if (invalidate) {
          synchronize();
          // Authentication revocation must not wait for another provider's response.
          if (states.get(state.provider.name) === state) {
            state.models = [];
            state.fetchedAt = null;
            state.error = error;
          }
        }
        await response.body?.cancel();
        return { state, error, invalidate };
      }
      const json = await response.json();
      if (!Array.isArray(json.data) || json.data.some(model => !model || typeof model.id !== "string" || !model.id)) {
        return { state, error: "Invalid model catalog" };
      }
      const fetchedAt = now();
      const unique = new Map();
      for (const model of json.data) {
        if (!unique.has(model.id)) unique.set(model.id, describe(model, state.provider, fetchedAt));
      }
      return { state, models: [...unique.values()], fetchedAt, error: null };
    } catch {
      // Do not expose raw error messages: they may contain an endpoint's credentials.
      return { state, error: "Model catalog unavailable" };
    } finally {
      clearTimeout(timer);
    }
  }

  async function list({ force = false } = {}) {
    synchronize();
    if (pending) {
      const generation = pendingStates;
      await pending;
      synchronize();
      if ([...states.values()].some(state => state.key && !generation.includes(state))) return list();
      return snapshot();
    }
    const due = [...states.values()].filter(state => state.key && (force || (now() >= state.retryAt && (
      state.fetchedAt === null || state.error !== null || now() - state.fetchedAt >= Math.min(config.modelTtlMs, config.modelStaleTtlMs)
    ))));
    if (due.length) {
      pendingStates = [...states.values()];
      pending = Promise.all(due.map(fetchProvider)).then(results => {
        synchronize();
        // Publish both providers together, discarding responses for rotated credentials.
        for (const result of results) {
          const state = result.state;
          if (states.get(state.provider.name) !== state) continue;
          state.error = result.error;
          state.retryAt = result.error === null ? 0 : now() + FAILURE_COOLDOWN_MS;
          if (result.models) {
            state.models = result.models;
            state.fetchedAt = result.fetchedAt;
          } else if (result.invalidate) {
            state.models = [];
            state.fetchedAt = null;
          }
        }
      }).finally(() => { pending = null; pendingStates = null; });
      await pending;
    }
    return snapshot();
  }

  function resolve(id) {
    if (typeof id !== "string" || !id) return null;
    const models = snapshot();
    const exact = models.find(model => model.id === id);
    if (exact) return exact;
    const original = models.filter(model => model.apiModel === id || model.name === id);
    if (original.length) return original.length === 1 ? original[0] : null;
    if (!id.endsWith(":latest")) return null;
    const alias = id.slice(0, -7);
    const canonical = models.find(model => model.id === alias);
    if (canonical) return canonical;
    const matches = models.filter(model => model.apiModel === alias || model.name === alias);
    return matches.length === 1 ? matches[0] : null;
  }

  function status() {
    snapshot();
    return { refreshing: pending !== null, providers: Object.fromEntries([...states].map(([name, state]) => {
      const age = state.fetchedAt === null ? null : now() - state.fetchedAt;
      const usable = age !== null && age < config.modelStaleTtlMs;
      const status = !state.key ? "disabled" : !usable ? (state.error ? "error" : age === null ? "uninitialized" : "expired") : state.error || age >= config.modelTtlMs ? "stale" : "fresh";
      return [name, { state: status, count: state.models.length, fetchedAt: state.fetchedAt, error: state.error }];
    })) };
  }

  return { list, resolve, refresh: () => list({ force: true }), status };
}

// The provider clients and legacy model exports all use this startup singleton.
export const modelRegistry = createModelRegistry(config);
