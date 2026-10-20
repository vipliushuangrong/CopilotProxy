import { config } from "./polyfill.js";
import { modelRegistry } from "./model-registry.js";

export function isDeepSeekAvailable() {
  return !!config.deepseekApiKey;
}

export function getDeepSeekApiKey() {
  return config.deepseekApiKey;
}

export async function getDeepSeekModels() {
  return (await modelRegistry.list()).filter(model => model.provider === "deepseek");
}

// Compatibility refresh: the registry owns all provider cache state.
export function clearDeepSeekCache() {
  return modelRegistry.refresh();
}
