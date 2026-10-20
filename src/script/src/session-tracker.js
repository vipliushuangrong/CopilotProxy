// Local bounded registries. Expiration is lazy; no background timer survives shutdown.
export function createSessionTracker({ ttlMs = 24 * 60 * 60 * 1000, maxEntries = 1000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || !Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("Session limits must be positive integers");
  }
  const entries = new Map();
  function sweep() {
    const time = now();
    for (const [key, entry] of entries) if (entry.expiresAt <= time) entries.delete(key);
  }
  return {
    set(key, value) {
      sweep();
      entries.delete(key);
      while (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
      entries.set(key, { value, expiresAt: now() + ttlMs });
      return this;
    },
    get(key) { sweep(); return entries.get(key)?.value; },
    has(key) { sweep(); return entries.has(key); },
    delete(key) { return entries.delete(key); },
    clear() { entries.clear(); },
    shutdown() { entries.clear(); },
    get size() { sweep(); return entries.size; },
    *keys() { sweep(); yield* entries.keys(); },
    *values() { sweep(); for (const entry of entries.values()) yield entry.value; },
    *entries() { sweep(); for (const [key, entry] of entries) yield [key, entry.value]; },
    [Symbol.iterator]() { return this.entries(); },
  };
}
export const _sessionRegistry = createSessionTracker();
export const _workspaceSessions = createSessionTracker();
export const _workspaceSummaries = createSessionTracker();
export const _taskCompletedSessions = createSessionTracker();
export const _recentlyCompleted = createSessionTracker();
export const _rateLimitedSessions = createSessionTracker();
export function shutdown() {
  for (const registry of [_sessionRegistry, _workspaceSessions, _workspaceSummaries, _taskCompletedSessions, _recentlyCompleted, _rateLimitedSessions]) registry.shutdown();
}
// No automatic task summaries or completion inference.
export function _summarizeCompletedTask() { return ""; }
