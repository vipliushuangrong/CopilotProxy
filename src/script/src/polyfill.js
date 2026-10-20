import { loadConfig } from "./config.js";

// Load before legacy modules read environment values during initialization.
export const config = loadConfig();

// Temporary environment bridge for legacy modules; preserve native Bun APIs.
if (typeof Bun === 'undefined') {
  globalThis.Bun = { env: process.env };
}
