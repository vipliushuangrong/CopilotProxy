// Local session activity only: no upstream ping and no retained conversation body.
export function createSessionKeepalive({ enabled = true, maxEntries = 1000, intervalMs = 60000,
  idleTimeoutMs = 1800000, now = Date.now,
  setInterval: startTimer = globalThis.setInterval, clearInterval: stopTimer = globalThis.clearInterval } = {}) {
  for (const value of [maxEntries, intervalMs, idleTimeoutMs]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Session activity limits must be positive integers");
  }
  if (intervalMs > 2147483647) throw new RangeError("Session activity interval exceeds the runtime timer limit of 2147483647 ms");
  const sessions = new Map();
  let timer;
  function stopIfEmpty() {
    if (!sessions.size && timer !== undefined) { stopTimer(timer); timer = undefined; }
  }
  function sweep() {
    const time = now();
    for (const [id, entry] of sessions) if (time - entry.lastActivity >= idleTimeoutMs) sessions.delete(id);
    stopIfEmpty();
  }
  return {
    trackSession(sessionId, model, _messages, clientTag) {
      if (!enabled || !sessionId || !model) return;
      sweep();
      sessions.delete(sessionId);
      while (sessions.size >= maxEntries) sessions.delete(sessions.keys().next().value);
      sessions.set(sessionId, { model, clientTag, lastActivity: now() });
      if (timer === undefined) { timer = startTimer(sweep, intervalMs); timer?.unref?.(); }
    },
    stopSession(sessionId) {
      const removed = sessions.delete(sessionId);
      stopIfEmpty();
      return removed;
    },
    shutdown() { sessions.clear(); stopIfEmpty(); },
    stats() {
      sweep();
      return { sessions: sessions.size, enabled, intervalMs, idleTimeoutMs, totalPings: 0 };
    },
  };
}
const manager = createSessionKeepalive();
export const trackSession = (...args) => manager.trackSession(...args);
export const stopSession = (...args) => manager.stopSession(...args);
export const shutdown = () => manager.shutdown();
export const stats = () => manager.stats();
