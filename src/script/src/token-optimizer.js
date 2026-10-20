// Optional optimization is deliberately limited to function descriptions.
// off: exact deep clone. lite: collapse description whitespace only.
// Legacy semantic/history compression levels are unsupported, never fallback.
import { config } from "./polyfill.js";

export const CompressionLevel = Object.freeze({
  OFF: "off", LITE: "lite", CAVEMAN: "caveman", STANDARD: "standard",
  AGGRESSIVE: "aggressive", ULTRA: "ultra", RTK: "rtk", STACKED: "stacked", DELTA: "delta",
});
export function validateCompressionLevel(level = config.compressionLevel) {
  if (level !== "off" && level !== "lite") {
    throw Object.assign(new Error("Unsupported compression level: " + level + "; use off or lite"), {
      code: "unsupported_compression", status: 400,
    });
  }
  return level;
}
export function compressDescription(description, level = config.compressionLevel) {
  validateCompressionLevel(level);
  return level === "lite" && typeof description === "string" ? description.replace(/\s+/g, " ").trim() : description;
}
export function compressToolSchema(schema, level = config.compressionLevel) {
  validateCompressionLevel(level);
  return structuredClone(schema);
}
export function compressToolDefinitions(tools, level = config.compressionLevel) {
  validateCompressionLevel(level);
  const result = structuredClone(tools);
  if (level === "lite") {
    for (const tool of result || []) {
      if (typeof tool.function?.description === "string") {
        tool.function.description = compressDescription(tool.function.description, level);
      }
    }
  }
  return result;
}
export function compressHistory(messages, level = config.compressionLevel) {
  // The old boolean isVSClient argument never enables historical rewriting.
  validateCompressionLevel(typeof level === "boolean" ? config.compressionLevel : level);
  return structuredClone(messages);
}
export function compressContent(content, level = config.compressionLevel) {
  validateCompressionLevel(level);
  return structuredClone(content);
}
export function compressBest(content) { return compressContent(content); }
export function compactIdentity() { return ""; }
export function compactToolInstructions() { return ""; }
export function compactOllamaToolInstructions() { return ""; }
export function compactCodeCompletionPrompt() { return ""; }
