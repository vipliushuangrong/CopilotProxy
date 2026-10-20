import { config } from "./polyfill.js";
import { modelRegistry } from "./model-registry.js";

export function isMiMoAvailable() {
  return !!config.mimoApiKey;
}

export function getMiMoApiKey() {
  return config.mimoApiKey;
}

export async function getMiMoModels() {
  return (await modelRegistry.list()).filter(model => model.provider === "mimo");
}

// Compatibility refresh: the registry owns all provider cache state.
export function clearMiMoCache() {
  return modelRegistry.refresh();
}
