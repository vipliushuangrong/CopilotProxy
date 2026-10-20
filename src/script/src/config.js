import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

export function getRuntime() {
  return process.versions.bun || typeof globalThis.Bun?.serve === "function" ? "bun" : "node";
}

export function loadConfig({ env = process.env, envPath } = {}) {
  const explicitPath = (envPath ?? env.SNET_ENV_PATH)?.trim();
  const path = explicitPath || resolve(process.cwd(), ".env");
  try {
    const file = parseEnv(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    for (const [key, value] of Object.entries(file)) {
      if (env[key] === undefined) env[key] = value;
    }
  } catch (error) {
    if (error.code !== "ENOENT" || explicitPath) throw error;
  }

  const text = (key, fallback) => env[key]?.trim() || fallback;
  const integer = (key, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) => {
    const raw = text(key, "");
    if (!raw) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`Invalid ${key}: expected an integer between ${min} and ${max}`);
    }
    return value;
  };
  const rawTemperature = text("DEFAULT_TEMPERATURE", "");
  const defaultTemperature = rawTemperature ? Number(rawTemperature) : null;
  if (defaultTemperature !== null && (!Number.isFinite(defaultTemperature) || defaultTemperature < 0 || defaultTemperature > 2)) {
    throw new Error("Invalid DEFAULT_TEMPERATURE: expected a number between 0 and 2");
  }

  return {
    requestLog: text("REQUEST_LOG", "true").toLowerCase() === "true",
    host: text("SERVER_HOST", "127.0.0.1"),
    port: integer("SERVER_PORT", 11434, 1, 65535),
    baseUrlDeepSeek: text("DEEPSEEK_BASE_URL", "https://api.deepseek.com").replace(/\/+$/, ""),
    baseUrlMiMo: text("MIMO_BASE_URL", "https://api.xiaomimimo.com/v1").replace(/\/+$/, ""),
    deepseekApiKey: text("DEEPSEEK_API_KEY", ""),
    mimoApiKey: text("MIMO_API_KEY", ""),
    maxRequestBodyBytes: integer("MAX_REQUEST_BODY_BYTES", 67108864),
    maxUpstreamResponseBytes: integer("MAX_UPSTREAM_RESPONSE_BYTES", 67108864),
    requestTimeoutMs: integer("REQUEST_TIMEOUT_MS", 300000),
    thinkingTimeoutMs: integer("THINKING_TIMEOUT_MS", 300000),
    maxRetries: integer("RETRY_MAX", 6, 0),
    retryBaseDelayMs: integer("RETRY_BASE_DELAY_MS", 100),
    thinkingConcurrency: integer("CONCURRENCY_THINKING", 5),
    standardConcurrency: integer("CONCURRENCY_STANDARD", 15),
    maxQueueSize: integer("MAX_QUEUE_SIZE", 100, 0),
    queueTimeoutMs: integer("QUEUE_TIMEOUT_MS", 30000),
    modelTtlMs: integer("MODEL_TTL_MS", 300000),
    modelStaleTtlMs: integer("MODEL_STALE_TTL_MS", 3600000, 1, 3600000),
    defaultTemperature,
    compressionLevel: text("COMPRESSION_LEVEL", "off"),
    language: text("SNET_LANGUAGE", "zh") === "en" ? "en" : "zh",
  };
}
