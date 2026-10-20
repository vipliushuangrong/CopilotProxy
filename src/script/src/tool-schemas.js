// Historical IDE schemas are not authoritative for current client tools.
// Keep these compatibility exports without inventing required arguments.
export const TOOL_SCHEMAS = Object.freeze({});
export function applyToolDefaults(_toolName, args) { return structuredClone(args); }
export function isKnownTool() { return false; }
export function normalizeToolType(call) { return structuredClone(call); }
