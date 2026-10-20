import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { ConcurrencyQueue, ModelConcurrencyManager, getConfig } from "../src/concurrency.js";
import { config } from "../src/polyfill.js";

// Releasing a slot and immediately acquiring another reproduced the old microtask race.
test("reserves a waiting slot before a new arrival can acquire it, across 1000 interleavings", async () => {
  const queue = new ConcurrencyQueue(1);
  for (let i = 0; i < 1000; i++) {
    const first = await queue.acquire();
    const waiting = queue.acquire();
    first();
    const arrival = queue.acquire();
    const second = await waiting;
    assert.equal(queue.getStats().running, 1);
    assert.equal(queue.getStats().queued, 1);
    second();
    (await arrival)();
    assert.equal(queue.getStats().running, 0);
  }
});

test("each lease releases once, including after clear and synchronous work failure", async () => {
  const queue = new ConcurrencyQueue(1);
  const release = await queue.acquire();
  queue.clearQueue();
  release();
  release();
  await assert.rejects(queue.run(() => { throw new Error("work failed"); }), /work failed/);
  assert.equal(queue.getStats().running, 0);
  assert.equal(queue.getStats().totalProcessed, 2);
});

test("increasing concurrency fills all new slots and lowering it waits for existing leases", async () => {
  const queue = new ConcurrencyQueue(1);
  const first = await queue.acquire();
  const second = queue.acquire();
  const third = queue.acquire();
  queue.setMaxConcurrency(3);
  assert.equal(queue.getStats().running, 3);
  assert.equal(queue.getStats().queued, 0);
  const releases = await Promise.all([second, third]);
  queue.setMaxConcurrency(1);
  const fourth = queue.acquire();
  first();
  releases[0]();
  assert.equal(queue.getStats().queued, 1);
  releases[1]();
  (await fourth)();
  assert.equal(queue.getStats().running, 0);
});

test("wakes higher priorities first and preserves FIFO within a priority", async () => {
  const queue = new ConcurrencyQueue(1);
  const release = await queue.acquire();
  const order = [];
  const jobs = [
    queue.run(() => order.push("low"), 0),
    queue.run(() => order.push("high first"), 2),
    queue.run(() => order.push("high second"), 2),
  ];
  release();
  await Promise.all(jobs);
  assert.deepEqual(order, ["high first", "high second", "low"]);
});

test("rejects queue overflow without disturbing active work", async () => {
  const queue = new ConcurrencyQueue(1, "bounded", { maxQueueSize: 1 });
  const release = await queue.acquire();
  const waiting = queue.acquire();
  await assert.rejects(queue.acquire(), { code: "QUEUE_FULL", status: 503 });
  assert.equal(queue.getStats().queued, 1);
  release();
  (await waiting)();
  const noWait = new ConcurrencyQueue(1, "no wait", { maxQueueSize: 0 });
  const noWaitRelease = await noWait.acquire();
  await assert.rejects(noWait.acquire(), { code: "QUEUE_FULL", status: 503 });
  noWaitRelease();
});

test("expires queued work at the configured wait timeout and removes its abort listener", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = new ConcurrencyQueue(1, "timed", { timeoutMs: 10 });
  const release = await queue.acquire();
  const controller = new AbortController();
  const waiting = assert.rejects(queue.acquire(0, { signal: controller.signal }), { code: "QUEUE_TIMEOUT", status: 504 });
  t.mock.timers.tick(10);
  await waiting;
  assert.equal(queue.getStats().queued, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  release();
});

test("per-acquire wait timeout overrides the queue default", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = new ConcurrencyQueue(1, "timed", { timeoutMs: 100 });
  const release = await queue.acquire();
  const waiting = assert.rejects(queue.acquire(0, { timeoutMs: 5 }), { code: "QUEUE_TIMEOUT", status: 504 });
  t.mock.timers.tick(5);
  await waiting;
  release();
});

test("pre-cancelled work never takes a slot or runs its callback", async () => {
  const queue = new ConcurrencyQueue(1);
  let called = false;
  await assert.rejects(queue.run(() => { called = true; }, 0, { signal: AbortSignal.abort() }), { code: "REQUEST_ABORTED", status: 499 });
  assert.equal(called, false);
  assert.equal(queue.getStats().running, 0);
});

test("cancelling queued work removes it and cleans listeners and timers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = new ConcurrencyQueue(1, "cancel", { maxQueueSize: 1, timeoutMs: 10 });
  const release = await queue.acquire();
  const controller = new AbortController();
  const waiting = assert.rejects(queue.acquire(0, { signal: controller.signal }), { code: "REQUEST_ABORTED", status: 499 });
  controller.abort(new Error("client disconnected"));
  await waiting;
  assert.equal(queue.getStats().queued, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  const replacement = queue.acquire();
  release();
  const replacementRelease = await replacement;
  t.mock.timers.tick(10);
  assert.equal(queue.getStats().running, 1);
  replacementRelease();
});

test("clear rejects all waiters and leaves active leases valid", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = new ConcurrencyQueue(1, "clear", { timeoutMs: 10 });
  const release = await queue.acquire();
  const controller = new AbortController();
  const waiters = [controller.signal, undefined].map(signal => assert.rejects(queue.acquire(0, { signal }), { code: "QUEUE_CLEARED", status: 503 }));
  queue.clearQueue();
  await Promise.all(waiters);
  t.mock.timers.tick(10);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(queue.getStats().running, 1);
  assert.equal(queue.getStats().queued, 0);
  release();
  (await queue.acquire())();
  assert.equal(queue.getStats().running, 0);
});

test("abort between slot grant and run prevents the callback and releases the lease", async () => {
  const queue = new ConcurrencyQueue(1);
  const release = await queue.acquire();
  const controller = new AbortController();
  let called = false;
  const waiting = assert.rejects(queue.run(() => { called = true; }, 0, { signal: controller.signal }), { code: "REQUEST_ABORTED", status: 499 });
  release();
  controller.abort();
  await waiting;
  assert.equal(called, false);
  assert.equal(queue.getStats().running, 0);
});

test("abort keeps running work leased until the callback settles", async () => {
  const queue = new ConcurrencyQueue(1);
  const controller = new AbortController();
  let finish;
  let receivedSignal;
  const running = queue.run(signal => {
    receivedSignal = signal;
    return new Promise(resolve => { finish = resolve; });
  }, 0, { signal: controller.signal });
  await Promise.resolve();
  controller.abort();
  assert.equal(receivedSignal, controller.signal);
  assert.equal(queue.getStats().running, 1);
  finish("settled");
  assert.equal(await running, "settled");
  assert.equal(queue.getStats().running, 0);
});

test("1000 requests at 50 concurrency stay bounded and cooperative cancellation drains within one second", async () => {
  const queue = new ConcurrencyQueue(50, "load", { maxQueueSize: 950 });
  const controllers = Array.from({ length: 1000 }, () => new AbortController());
  let active = 0;
  let peak = 0;
  const work = controllers.map(controller => queue.run(async signal => {
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    } finally {
      active--;
    }
  }, 0, { signal: controller.signal }).catch(error => {
    assert.equal(error.code, "REQUEST_ABORTED");
  }));
  await Promise.resolve();
  assert.equal(queue.getStats().running, 50);
  assert.equal(queue.getStats().queued, 950);
  const start = performance.now();
  for (const controller of controllers) controller.abort();
  await Promise.all(work);
  assert.equal(peak, 50);
  assert.equal(queue.getStats().running, 0);
  assert.equal(queue.getStats().queued, 0);
  assert.ok(performance.now() - start < 1000);
});

test("rejects non-finite, fractional and out-of-range queue configuration", async () => {
  for (const value of [NaN, Infinity, -1, 0, 1.5]) {
    assert.throws(() => new ConcurrencyQueue(value), RangeError);
  }
  const queue = new ConcurrencyQueue(1);
  assert.throws(() => queue.setMaxConcurrency(NaN), RangeError);
  assert.equal(queue.getStats().maxConcurrency, 1);
  for (const value of [NaN, Infinity, -1, 1.5]) {
    assert.throws(() => new ConcurrencyQueue(1, "invalid", { maxQueueSize: value }), RangeError);
  }
  for (const value of [NaN, Infinity, -1, 0, 1.5]) {
    assert.throws(() => new ConcurrencyQueue(1, "invalid", { timeoutMs: value }), RangeError);
    await assert.rejects(queue.acquire(0, { timeoutMs: value }), RangeError);
  }
});

test("rejects a constructor wait timeout above the runtime timer maximum", () => {
  assert.throws(() => new ConcurrencyQueue(1, "overflow", { timeoutMs: 2147483648 }), {
    name: "RangeError",
    message: "timeoutMs must be an integer between 1 and 2147483647",
  });
});

test("rejects a per-acquire wait timeout above the runtime timer maximum", async () => {
  const queue = new ConcurrencyQueue(1);
  const release = await queue.acquire();
  try {
    await assert.rejects(queue.acquire(0, { timeoutMs: 2147483648 }), {
      name: "RangeError",
      message: "timeoutMs must be an integer between 1 and 2147483647",
    });
  } finally {
    release();
  }
  assert.equal(queue.getStats().queued, 0);
});

test("maximum accepted wait timers remain queued without overflow warnings and clear promptly", async () => {
  const warnings = [];
  const onWarning = warning => { if (warning.name === "TimeoutOverflowWarning") warnings.push(warning); };
  process.on("warning", onWarning);
  const queue = new ConcurrencyQueue(1, "maximum", { timeoutMs: 2147483647 });
  const release = await queue.acquire();
  const waiters = [queue.acquire(), queue.acquire(0, { timeoutMs: 2147483647 })]
    .map(waiting => waiting.then(() => null, error => error));
  try {
    // Exercise real runtime timers: an overflow would expire at 1 ms.
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(queue.getStats().queued, 2);
    assert.deepEqual(warnings, []);
  } finally {
    queue.clearQueue();
    release();
    process.removeListener("warning", onWarning);
  }
  for (const error of await Promise.all(waiters)) assert.equal(error?.code, "QUEUE_CLEARED");
  assert.equal(queue.getStats().running, 0);
  assert.equal(queue.getStats().queued, 0);
});

test("manager selects queues only from actual thinking state and does not retry", async () => {
  const manager = ModelConcurrencyManager.getInstance();
  assert.equal(getConfig().thinkingConcurrency, config.thinkingConcurrency);
  assert.equal(getConfig().maxQueueSize, config.maxQueueSize);
  await manager.runRequest("ordinary", () => {
    assert.equal(manager.getStats().thinking.running, 1);
    assert.equal(manager.getStats().standard.running, 0);
  }, true, { thinking: true });
  let attempts = 0;
  await assert.rejects(manager.runRequest("deepseek-r1-thinking", () => {
    assert.equal(manager.getStats().standard.running, 1);
    attempts++;
    throw Object.assign(new Error("service unavailable"), { status: 503 });
  }, true, { thinking: false }), { status: 503 });
  assert.equal(attempts, 1);
  assert.equal(manager.getTimeoutMs("thinking", { thinking: true }), config.thinkingTimeoutMs);
  assert.equal(manager.getTimeoutMs("thinking"), config.requestTimeoutMs);
});

test("legacy model bridge tracks leases separately and returned releases are idempotent", async () => {
  const manager = ModelConcurrencyManager.getInstance();
  const first = await manager.acquireModel("thinking");
  const second = await manager.acquireModel("thinking");
  assert.equal(manager.getStats().standard.running, 2);
  first();
  first();
  assert.equal(manager.getStats().standard.running, 1);
  manager.releaseModel("thinking");
  second();
  manager.releaseModel("thinking");
  assert.equal(manager.getStats().standard.running, 0);
});
