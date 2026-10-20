import { createHash, randomUUID } from "node:crypto";

export const _reasoningCacheMaxEntries = 5000;
const scopeFields = ["sessionId", "provider", "endpointFingerprint", "credentialFingerprint"];
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}
const digest = value => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
function scopeKey(scope) {
  if (!scope || scopeFields.some(key => typeof scope[key] !== "string" || !scope[key].trim())) return undefined;
  return digest(scopeFields.map(key => scope[key]));
}

// Identity retains exact content, call IDs, names, arguments and other native
// fields. Only the reasoning being restored is excluded.
export function reasoningIdentity(message) {
  if (!message || message.role !== "assistant") return undefined;
  const { reasoning_content, thinking, ...identity } = message;
  return identity;
}

// Fixed-size rolling context: hash each exact message once rather than
// repeatedly serializing the entire prefix for every assistant turn.
export function createReasoningHistory(messages = []) {
  let prefix = digest(["reasoning-history-v1"]);
  function append(message) {
    prefix = digest([prefix, message.role === "assistant" ? reasoningIdentity(message) : message]);
  }
  for (const message of messages) append(message);
  return {
    append,
    identity(message) {
      const assistant = reasoningIdentity(message);
      return assistant ? { historyFingerprint: prefix, assistant } : undefined;
    },
  };
}
export function createReasoningStore({ ttlMs = 24 * 60 * 60 * 1000, maxEntries = _reasoningCacheMaxEntries,
  maxBytes = 16 * 1024 * 1024, now = Date.now } = {}) {
  for (const value of [ttlMs, maxEntries, maxBytes]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError("Reasoning store limits must be positive integers");
  }
  const entries = new Map();
  let bytes = 0;
  function remove(key) {
    const entry = entries.get(key);
    if (!entry) return false;
    bytes -= entry.bytes;
    return entries.delete(key);
  }
  function sweep() {
    const time = now();
    for (const [key, entry] of entries) if (entry.expiresAt <= time) remove(key);
  }
  function keyFor(scope, identity) {
    const prefix = scopeKey(scope);
    if (!prefix || identity == null || identity === "") return undefined;
    const assistant = typeof identity === "object" && identity.role === "assistant" ? reasoningIdentity(identity) : identity;
    return prefix + digest([scope.model ?? null, assistant]);
  }
  return {
    put(scope, identity, text) {
      sweep();
      const key = keyFor(scope, identity);
      if (!key || typeof text !== "string") return false;
      // Bound retained UTF-8 payload plus the two fixed SHA-256 hex keys.
      const size = Buffer.byteLength(text, "utf8") + Buffer.byteLength(key, "utf8");
      remove(key);
      if (size > maxBytes) return false;
      while (entries.size >= maxEntries || bytes + size > maxBytes) remove(entries.keys().next().value);
      entries.set(key, { text, bytes: size, expiresAt: now() + ttlMs });
      bytes += size;
      return true;
    },
    get(scope, identity) {
      sweep();
      return entries.get(keyFor(scope, identity))?.text;
    },
    deleteSession(scope) {
      const prefix = scopeKey(scope);
      if (prefix) for (const key of entries.keys()) if (key.startsWith(prefix)) remove(key);
    },
    clear() { entries.clear(); bytes = 0; },
    get size() { sweep(); return entries.size; },
    keys() { sweep(); return entries.keys(); },
    delete: remove,
  };
}

export const _crossReqReasoningCache = createReasoningStore();
export function _assistantNeedsReasoning(message) { return message?.role === "assistant"; }
export function _startPrompt(messages) {
  return (messages || []).filter(m => m.role === "user").map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
}

// Compatibility adapter: the old signature has no session authentication.
// Recovery stays disabled unless the caller explicitly supplies a complete scope.
export function createReasoningContext(messages, model, workspaceRoot, clientTag, provider, thinkingTag, deps = {}) {
  const scope = deps.scope ? { ...deps.scope, model } : undefined;
  const store = deps.store || _crossReqReasoningCache;
  const history = createReasoningHistory(messages);
  const sessionId = scopeKey(scope) ? scope.sessionId : randomUUID();
  const sessionEntry = { id: sessionId, createdAt: new Date().toISOString(), clientTag, workspaceRoot };
  return {
    conv: sessionId, sessionId, sessionEntry, isNew: true,
    sessionPrefix: "[" + sessionId + "]", seslog() {},
    workspaceContinuity: null, wsKey: null, effectiveWorkspace: workspaceRoot,
    curStartPrompt: _startPrompt(messages), isContinuation: false, reset() {},
    cache(message, mdl, text) { return store.put(scope ? { ...scope, model: mdl } : undefined, history.identity(message), text); },
    get(message, mdl) {
      if (typeof message?.reasoning_content === "string") return message.reasoning_content;
      if (typeof message?.thinking === "string") return message.thinking;
      return store.get(scope ? { ...scope, model: mdl } : undefined, history.identity(message));
    },
    crossCacheSize() { return store.size; },
  };
}
