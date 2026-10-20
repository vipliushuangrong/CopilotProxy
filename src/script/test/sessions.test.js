import test from 'node:test';
import assert from 'node:assert/strict';
import * as cache from '../src/reasoning-cache.js';
import * as replay from '../src/reasoning-replay.js';
import * as tracker from '../src/session-tracker.js';
import * as keepalive from '../src/session-keepalive.js';
import { normalizeMessages } from '../src/message-pipeline.js';
const scope = { sessionId: 'session-a', provider: 'deepseek', endpointFingerprint: 'endpoint-a', credentialFingerprint: 'account-a' };
const assistant = { role: 'assistant', content: 'same reply', tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } }] };
test('reasoning requires explicit complete scope and exact assistant/tool identity', () => {
  assert.equal(typeof cache.createReasoningStore, 'function');
  const store = cache.createReasoningStore(); assert.equal(store.put(scope, assistant, 'private'), true);
  assert.equal(store.get(scope, structuredClone(assistant)), 'private');
  for (const field of Object.keys(scope)) {
    assert.equal(store.get({ ...scope, [field]: 'other' }, assistant), undefined);
    const incomplete = { ...scope }; delete incomplete[field];
    assert.equal(store.put(incomplete, assistant, 'must not save'), false);
    assert.equal(store.get(incomplete, assistant), undefined);
  }
  for (const changed of [{ ...assistant, content: 'different' }, { ...assistant, tool_calls: [{ ...assistant.tool_calls[0], id: 'b' }] }, { ...assistant, tool_calls: [{ ...assistant.tool_calls[0], function: { name: 'read', arguments: '{"path":"b"}' } }] }]) assert.equal(store.get(scope, changed), undefined);
  store.deleteSession(scope); assert.equal(store.get(scope, assistant), undefined);
});
test('same workspace and opening prompt do not infer session continuity', () => {
  const create = () => cache.createReasoningContext([{ role: 'user', content: 'same prompt' }], 'model', 'C:/same', 'VS', 'deepseek', 'enabled');
  const one = create(); one.cache(assistant, 'model', 'secret');
  const two = create(); assert.equal(two.get(assistant, 'model'), undefined); assert.equal(two.workspaceContinuity, null);
});
test('model changes isolate reasoning and deleteSession clears all models only in exact scope', () => {
  const store = cache.createReasoningStore();
  store.put({ ...scope, model: 'one' }, assistant, 'one');
  store.put({ ...scope, model: 'two' }, assistant, 'two');
  store.put({ ...scope, sessionId: 'other', model: 'one' }, assistant, 'other');
  assert.equal(store.get({ ...scope, model: 'three' }, assistant), undefined);
  store.deleteSession(scope);
  assert.equal(store.get({ ...scope, model: 'one' }, assistant), undefined);
  assert.equal(store.get({ ...scope, model: 'two' }, assistant), undefined);
  assert.equal(store.get({ ...scope, sessionId: 'other', model: 'one' }, assistant), 'other');
});
test('native Ollama reasoning and provider-specific requirement predicate are honored', () => {
  const input = [{ role: 'assistant', content: 'no tool reply' }, { ...assistant, thinking: 'native thinking' }];
  const output = replay.restoreReasoningHistory(input, { required: message => !!message.tool_calls?.length });
  assert.deepEqual(output[0], input[0]);
  assert.equal(output[1].reasoning_content, 'native thinking');
  assert.equal(input[1].reasoning_content, undefined);
});
test('reasoning TTL, entry and UTF-8 byte bounds apply to all entries', () => {
  assert.equal(typeof cache.createReasoningStore, 'function');
  let now = 100;
  const store = cache.createReasoningStore({ ttlMs: 10, maxEntries: 2, maxBytes: 1000, now: () => now });
  store.put(scope, 'a', '甲'); store.put(scope, 'b', '乙'); store.put(scope, 'c', '丙');
  assert.equal(store.get(scope, 'a'), undefined); assert.equal(store.get(scope, 'c'), '丙');
  now = 110; assert.equal(store.get(scope, 'c'), undefined);
  const bytes = cache.createReasoningStore({ maxBytes: 270 });
  bytes.put(scope, 'a', '甲'.repeat(10)); bytes.put(scope, 'b', '乙'.repeat(10));
  assert.equal(bytes.get(scope, 'a'), undefined); assert.equal(bytes.get(scope, 'b'), '乙'.repeat(10));
  assert.equal(bytes.put(scope, 'too-big', 'x'.repeat(300)), false);
  bytes.clear(); assert.equal(bytes.get(scope, 'b'), undefined);
});
test('required reasoning missing after restart errors; native reasoning wins over cache', () => {
  assert.equal(typeof replay.restoreReasoningHistory, 'function');
  const store = cache.createReasoningStore(); store.put(scope, cache.createReasoningHistory().identity(assistant), 'cached');
  assert.equal(replay.restoreReasoningHistory([assistant], { scope, store, required: true })[0].reasoning_content, 'cached');
  assert.equal(replay.restoreReasoningHistory([{ ...assistant, reasoning_content: 'native' }], { scope, store, required: true })[0].reasoning_content, 'native');
  store.clear();
  assert.throws(() => replay.restoreReasoningHistory([assistant], { scope, store, required: true }), { code: 'missing_reasoning_history', status: 400 });
  assert.deepEqual(replay.restoreReasoningHistory([assistant], { store }), [assistant]);
  assert.throws(() => replay.restoreReasoningHistory([assistant], { store, required: true }), { code: 'missing_reasoning_history' });
});

test('reasoning recovery binds exact preceding history and never falls back to bare assistant entries', () => {
  const store = cache.createReasoningStore();
  const before = [{ role: 'system', content: 'system' }, { role: 'user', content: 'Q1' }];
  const reply = { role: 'assistant', content: 'OK' };
  store.put(scope, cache.createReasoningHistory(before).identity(reply), 'scoped reasoning');
  store.put(scope, reply, 'bare entry must not restore');
  const restored = replay.restoreReasoningHistory([...before, reply], { scope, store, required: true });
  assert.equal(restored[2].reasoning_content, 'scoped reasoning');
  for (const changed of [[], before.slice(1), [{ ...before[0], content: 'changed system' }, before[1]], [...before].reverse()]) {
    assert.throws(() => replay.restoreReasoningHistory([...changed, reply], { scope, store, required: true }), { code: 'missing_reasoning_history' });
  }
});

test('rolling reasoning identity excludes reasoning fields but preserves tool-result bytes and native argument strings', () => {
  const prefix = [{ role: 'user', content: 'Q' }, { ...assistant, reasoning_content: 'reason A' }, { role: 'tool', tool_call_id: 'a', content: 'result', reasoning_content: 'tool extension' }];
  const reply = { role: 'assistant', content: 'OK' };
  const identity = cache.createReasoningHistory(prefix).identity(reply);
  const stripped = structuredClone(prefix); delete stripped[1].reasoning_content;
  assert.deepEqual(cache.createReasoningHistory(stripped).identity(reply), identity);
  stripped[1].thinking = 'native alternate reasoning';
  assert.deepEqual(cache.createReasoningHistory(stripped).identity(reply), identity);
  stripped[2].reasoning_content = 'changed tool extension';
  assert.notDeepEqual(cache.createReasoningHistory(stripped).identity(reply), identity);
  stripped[2].reasoning_content = 'tool extension';
  stripped[2].content = 'changed result';
  assert.notDeepEqual(cache.createReasoningHistory(stripped).identity(reply), identity);
  stripped[2].content = 'result'; stripped[1].tool_calls[0].function.arguments = '{ "path":"a" }';
  assert.notDeepEqual(cache.createReasoningHistory(stripped).identity(reply), identity);
  const incremental = cache.createReasoningHistory(); for (const message of prefix) incremental.append(message);
  assert.deepEqual(incremental.identity(reply), identity);
  assert.equal(identity.historyFingerprint.length, 64);
});
test('nullable reasoning is absent for required policy but preserved when optional', () => {
  const input = [{ role: 'assistant', content: 'Hello', reasoning_content: null }, { role: 'user', content: 'Continue' }];
  const restore = required => replay.restoreReasoningHistory(normalizeMessages(input), { required });
  assert.throws(() => restore(true), { code: 'missing_reasoning_history', status: 400 });
  assert.deepEqual(restore(false), input);
});
test('local registries bound entries, expire every state type and shutdown', () => {
  assert.equal(typeof tracker.createSessionTracker, 'function');
  let now = 0; const state = tracker.createSessionTracker({ ttlMs: 10, maxEntries: 2, now: () => now });
  state.set('a', true); state.set('b', { content: 'metadata' }); state.set('c', true);
  assert.equal(state.has('a'), false); assert.equal(state.size, 2);
  now = 10; assert.equal(state.size, 0);
  state.set('a', true); state.shutdown(); assert.equal(state.size, 0);
});
test('keepalive retains bounded local metadata, expires idle state and stops all timers', () => {
  assert.equal(typeof keepalive.createSessionKeepalive, 'function');
  let now = 0, tick; const timers = new Set();
  const manager = keepalive.createSessionKeepalive({ maxEntries: 1, idleTimeoutMs: 10, intervalMs: 5, now: () => now,
    setInterval: fn => { tick = fn; const id = { unref() {} }; timers.add(id); return id; }, clearInterval: id => timers.delete(id) });
  manager.trackSession('a', 'ds/model', [{ role: 'user', content: 'private' }], 'VS');
  manager.trackSession('b', 'mimo/model', [{ role: 'user', content: 'other' }], 'VS');
  assert.equal(manager.stats().sessions, 1); assert.equal(manager.stats().totalPings, 0);
  assert.equal(manager.stopSession('a'), false); assert.equal(timers.size, 1);
  now = 10; tick(); assert.equal(manager.stats().sessions, 0); assert.equal(timers.size, 0);
  manager.trackSession('c', 'ds/model', [], 'VS'); manager.shutdown();
  assert.equal(timers.size, 0); assert.equal(manager.stats().sessions, 0);
});
test('maximum timer delay is scheduled unchanged without capping lazy expiration', () => {
  let delay, tick, now = 0;
  const manager = keepalive.createSessionKeepalive({ intervalMs: 2147483647, idleTimeoutMs: 2147483648, now: () => now,
    setInterval: (callback, ms) => { tick = callback; delay = ms; return 1; }, clearInterval() {} });
  manager.trackSession('max', 'model', [], 'test');
  assert.equal(delay, 2147483647);
  now = 2147483647; tick(); assert.equal(manager.stats().sessions, 1);
  now = 2147483648; tick(); assert.equal(manager.stats().sessions, 0);
  manager.shutdown();
});
test('timer delay above runtime maximum rejects before scheduling', () => {
  assert.throws(() => keepalive.createSessionKeepalive({ intervalMs: 2147483648 }), RangeError);
});
