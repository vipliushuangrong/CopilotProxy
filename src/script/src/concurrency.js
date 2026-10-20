// ── Bounded Concurrency Queues ──
// Enriched from https://github.com/punal100/antigravity-copilot
//
// Lease-based limiter with separate queues for actual request thinking state.

import { config } from "./polyfill.js";
import { t } from "./i18n.js";
import { log as modLog } from "./logger.js";
const log = (msg) => modLog(`[queue] ${msg}`);

// ── Config helpers ──
function getConfig() {
  return {
    thinkingConcurrency: config.thinkingConcurrency,
    standardConcurrency: config.standardConcurrency,
    maxQueueSize: config.maxQueueSize,
    queueTimeoutMs: config.queueTimeoutMs,
    maxRetries: config.maxRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
    thinkingTimeoutMs: config.thinkingTimeoutMs,
    requestTimeoutMs: config.requestTimeoutMs,
    maxRequestBodyBytes: config.maxRequestBodyBytes,
    truncateToolOutput: Bun.env.TRUNCATE_TOOL_OUTPUT !== "false",
    maxToolOutputChars: Math.max(1000, parseInt(Bun.env.MAX_TOOL_OUTPUT_CHARS || "12000", 10)),
    toolOutputHeadChars: Math.max(0, parseInt(Bun.env.TOOL_OUTPUT_HEAD_CHARS || "6000", 10)),
    toolOutputTailChars: Math.max(0, parseInt(Bun.env.TOOL_OUTPUT_TAIL_CHARS || "2000", 10)),
  };
}

// ── ConcurrencyQueue ──

function positiveInteger(value, name, min = 1) {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${name} must be an integer >= ${min}`);
  return value;
}

function waitTimeout(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
    throw new RangeError("timeoutMs must be an integer between 1 and 2147483647");
  }
  return value;
}

function queueError(message, code, status, cause) {
  const error = new Error(message, { cause });
  error.name = code === "REQUEST_ABORTED" ? "AbortError" : "QueueError";
  error.code = code;
  error.status = status;
  return error;
}

function aborted(signal) {
  return queueError("Request aborted", "REQUEST_ABORTED", 499, signal.reason);
}

export class ConcurrencyQueue {
  constructor(maxConcurrency = 2, name = "default", { maxQueueSize = config.maxQueueSize, timeoutMs = config.queueTimeoutMs } = {}) {
    this.maxConcurrency = positiveInteger(maxConcurrency, "maxConcurrency");
    this.maxQueueSize = positiveInteger(maxQueueSize, "maxQueueSize", 0);
    this.timeoutMs = waitTimeout(timeoutMs);
    this.name = name;
    this.running = 0;
    this.queue = [];
    this._totalQueued = 0;
    this._totalProcessed = 0;
  }

  getStats() {
    return {
      name: this.name,
      running: this.running,
      queued: this.queue.length,
      maxConcurrency: this.maxConcurrency,
      totalQueued: this._totalQueued,
      totalProcessed: this._totalProcessed,
    };
  }

  setMaxConcurrency(max) {
    this.maxConcurrency = positiveInteger(max, "maxConcurrency");
    this._releaseNext();
  }

  async run(fn, priority = 0, opts = {}) {
    const release = await this.acquire(priority, opts);
    try {
      if (opts.signal?.aborted) throw aborted(opts.signal);
      // Running work owns signal propagation; retain its slot until it settles.
      return await fn(opts.signal);
    } finally {
      release();
    }
  }

  async acquire(priority = 0, { signal, timeoutMs = this.timeoutMs } = {}) {
    waitTimeout(timeoutMs);
    if (signal?.aborted) throw aborted(signal);
    if (this.running < this.maxConcurrency) {
      this._totalQueued++;
      return this._lease();
    }
    if (this.queue.length >= this.maxQueueSize) throw queueError("Queue capacity exceeded", "QUEUE_FULL", 503);
    this._totalQueued++;
    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const item = {
        priority,
        grant: () => {
          cleanup();
          resolve(this._lease());
        },
        reject: error => {
          const index = this.queue.indexOf(item);
          if (index < 0) return;
          this.queue.splice(index, 1);
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => item.reject(aborted(signal));
      const index = this.queue.findIndex(waiting => priority > waiting.priority);
      if (index < 0) this.queue.push(item);
      else this.queue.splice(index, 0, item);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => item.reject(queueError("Queue acquire timeout", "QUEUE_TIMEOUT", 504)), timeoutMs);
    });
  }

  _lease() {
    this.running++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running--;
      this._totalProcessed++;
      this._releaseNext();
    };
  }

  _releaseNext() {
    // grant() reserves synchronously before any waiter resumes in a microtask.
    while (this.running < this.maxConcurrency && this.queue.length > 0) {
      this.queue.shift().grant();
    }
  }

  clearQueue() {
    const error = queueError("Queue cleared", "QUEUE_CLEARED", 503);
    for (const item of [...this.queue]) item.reject(error);
  }
}

// ── Retry with Exponential Backoff ──

export class RateLimitError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = "RateLimitError";
    this.status = status;
    this.body = body;
  }
}

export async function retryWithBackoff(fn, options = {}) {
  const {
    maxRetries = 3,
    baseDelayMs = 100,
    maxDelayMs = 30000,
    jitterFactor = 0.3,
    onRetry,
  } = options;

  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (!_shouldRetry(err) || attempt >= maxRetries) {
        throw err;
      }

      attempt++;
      const exponentialDelay = baseDelayMs * Math.pow(2, attempt);
      const jitter = (1 - jitterFactor / 2 + Math.random() * jitterFactor);
      const delay = Math.min(Math.floor(exponentialDelay * jitter), maxDelayMs);

      if (onRetry) onRetry(attempt, delay, err);

      log(t("retryAttempt", attempt, maxRetries, delay, err.message?.slice(0, 80) ?? "unknown"));
      await _sleep(delay);
    }
  }
}

function _shouldRetry(err) {
  // Expected error contract: errors that have exhausted retries carry `_retriesExhausted: true`
  // zenRequest handles its own 429 retries — don't double-retry
  if (err?._retriesExhausted) return false;
  // M12: RateLimitError with status 429 should not retry (already handled by upstream)
  if (err instanceof RateLimitError && err.status === 429) return false;
  const status = err?.response?.status ?? err?.status ?? err?.statusCode;
  if (status === 429) return false;
  const msg = err?.message?.toLowerCase() || "";
  if (/429|rate limit|too many requests|quota exceeded|resource_exhausted/i.test(msg)) return false;
  // Retry on server errors (502/503/504) and network errors
  if (status >= 500 && status < 600) return true;
  if (err instanceof Error && /econnrefused|econnreset|enotfound|etimedout|socket|network/i.test(msg)) return true;
  return false;
}

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── ModelConcurrencyManager ──

let _instance = null;

export class ModelConcurrencyManager {
  constructor() {
    if (_instance) throw new Error("ModelConcurrencyManager is a singleton. Use ModelConcurrencyManager.getInstance() instead.");
    const cfg = getConfig();
    this.thinkingQueue = new ConcurrencyQueue(cfg.thinkingConcurrency, "thinking");
    this.standardQueue = new ConcurrencyQueue(cfg.standardConcurrency, "standard");
    this._legacyLeases = new Map();
    _instance = this;
  }

  static getInstance() {
    if (!_instance) new ModelConcurrencyManager();
    return _instance;
  }

  async runRequest(modelName, fn, enableRetry = true, opts = {}) {
    // enableRetry remains positional for legacy callers; the transport owns retries.
    const queue = opts.thinking === true ? this.thinkingQueue : this.standardQueue;
    return queue.run(fn, opts.priority ?? 0, opts);
  }

  async acquireModel(modelName, opts = {}) {
    const queue = opts.thinking === true ? this.thinkingQueue : this.standardQueue;
    const release = await queue.acquire(opts.priority ?? 0, opts);
    const leases = this._legacyLeases.get(modelName) ?? [];
    this._legacyLeases.set(modelName, leases);
    const releaseOnce = () => {
      const index = leases.indexOf(releaseOnce);
      if (index < 0) return;
      leases.splice(index, 1);
      if (leases.length === 0) this._legacyLeases.delete(modelName);
      release();
    };
    leases.push(releaseOnce);
    return releaseOnce;
  }

  releaseModel(modelName) {
    this._legacyLeases.get(modelName)?.[0]?.();
  }

  updateFromConfig() {
    const cfg = getConfig();
    this.thinkingQueue.setMaxConcurrency(cfg.thinkingConcurrency);
    this.standardQueue.setMaxConcurrency(cfg.standardConcurrency);
    for (const queue of [this.thinkingQueue, this.standardQueue]) {
      queue.maxQueueSize = cfg.maxQueueSize;
      queue.timeoutMs = cfg.queueTimeoutMs;
    }
  }

  getStats() {
    return {
      thinking: this.thinkingQueue.getStats(),
      standard: this.standardQueue.getStats(),
    };
  }

  getTimeoutMs(modelName, opts = {}) {
    const cfg = getConfig();
    return opts.thinking === true ? cfg.thinkingTimeoutMs : cfg.requestTimeoutMs;
  }

  clearQueues() {
    this.thinkingQueue.clearQueue();
    this.standardQueue.clearQueue();
  }
}

// ── Tool Output Truncation ──

export function truncateToolMessagesInPayload(payload, opts = {}) {
  const cfg = getConfig();

  const maxChars = opts.maxChars ?? cfg.maxToolOutputChars;
  let headChars = opts.headChars ?? cfg.toolOutputHeadChars;
  let tailChars = opts.tailChars ?? cfg.toolOutputTailChars;

  if (maxChars <= 0 || !cfg.truncateToolOutput) return { truncatedMessages: 0, originalTotalChars: 0, finalTotalChars: 0 };

  if (headChars + tailChars > maxChars) {
    headChars = Math.min(headChars, maxChars);
    tailChars = Math.max(0, maxChars - headChars);
  }

  let truncatedMessages = 0;
  let originalTotalChars = 0;
  let finalTotalChars = 0;

  const messages = payload?.messages;
  if (!Array.isArray(messages)) return { truncatedMessages, originalTotalChars, finalTotalChars };

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role !== "tool") continue;
    if (typeof msg.content !== "string") continue;

    const original = msg.content;
    originalTotalChars += original.length;

    if (original.length <= maxChars) {
      finalTotalChars += original.length;
      continue;
    }

    const head = original.slice(0, headChars);
    const tail = tailChars > 0 ? original.slice(-tailChars) : "";
    const omitted = original.length - head.length - tail.length;
    const marker = `\n\n...[tool output truncated: ${omitted} chars omitted]...\n\n`;
    const newContent = head + marker + tail;
    // NOTE: messages array is mutated in-place to avoid creating a full copy of potentially
    // large conversation arrays. The caller (request handler) discards the messages array
    // after this function returns, so immutability would provide no safety benefit here.
    const idx = messages.indexOf(msg);
    messages[idx] = { ...msg, content: newContent };
    truncatedMessages++;
    finalTotalChars += newContent.length;
  }

  return { truncatedMessages, originalTotalChars, finalTotalChars };
}

// ── Request Body Size Check ──

export function checkRequestBodySize(bodyJson, maxBytes) {
  const cfg = getConfig();
  const limit = maxBytes ?? cfg.maxRequestBodyBytes;
  const bodyStr = JSON.stringify(bodyJson);
  const bytes = Buffer.byteLength(bodyStr, "utf8");
  if (bytes > limit) {
    return {
      exceeds: true,
      bytes,
      limit,
      message: `Request body (${bytes} bytes) exceeds proxy limit (${limit} bytes). Consider reducing tool output/context or enabling tool output truncation.`,
    };
  }
  return { exceeds: false, bytes, limit };
}

export { getConfig };
