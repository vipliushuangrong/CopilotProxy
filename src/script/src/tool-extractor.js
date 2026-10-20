// Native tool calls only. Text, reasoning and examples are never actions.
function error(code, message) {
  return Object.assign(new Error(message), { code, status: 400 });
}
export function normalizeToolCall(call, { tools } = {}) {
  if (!call || typeof call !== "object" || Array.isArray(call)) {
    throw error("invalid_tool_call", "Tool call must be an object");
  }
  const result = structuredClone(call);
  if (result.id !== undefined && (typeof result.id !== "string" || !result.id)) {
    throw error("invalid_tool_call", "Tool call ID must be a nonempty string");
  }
  const custom = result.type === "custom";
  const fn = custom ? result.custom : result.function;
  if (!fn || typeof fn.name !== "string" || !fn.name.trim() ||
      (result.type !== undefined && !["function", "custom"].includes(result.type))) {
    throw error("invalid_tool_call", "Tool call requires a supported type and name");
  }
  const definition = tools?.find(tool => (custom ? tool.custom?.name : tool.function?.name) === fn.name);
  if (tools && !definition) throw error("undeclared_tool", "Tool call is not declared in this request");
  if (custom) {
    if (typeof fn.input !== "string") throw error("invalid_tool_arguments", "Custom tool input must be a string");
    return result;
  }
  let args;
  try {
    args = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : fn.arguments;
  } catch {
    throw error("invalid_tool_arguments", "Tool arguments must be valid JSON");
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw error("invalid_tool_arguments", "Function arguments must be a JSON object");
  }
  // Check only explicit top-level requirements. Preserve the whole schema;
  // provider/client validation owns full JSON Schema semantics.
  for (const name of definition?.function?.parameters?.required || []) {
    if (!Object.hasOwn(args, name)) throw error("invalid_tool_arguments", "Tool arguments omit a required property: " + name);
  }
  if (typeof fn.arguments !== "string") fn.arguments = JSON.stringify(args);
  if (result.type === undefined) result.type = "function";
  return result;
}
export function extractToolCalls(text) { return { content: text, toolCalls: [] }; }
export function hasXMLToolCalls() { return false; }
export function parseXMLToolCalls() { return []; }
export function fixPathEscapes(text) { return text; }
export function getWorkspaceRoot(messages) {
  for (const m of messages) {
    // Only check assistant/system messages — user messages could poison the workspace root
    if (m.role !== "assistant" && m.role !== "system") continue;
    const c = typeof m.content === "string" ? m.content : "";
        // Match: "workspace root path is: <path>" (most specific, try first)
    const m2 = c.match(/workspace root path is:\s*(\S+)/i);
    if (m2) return m2[1].replace(/\\+$/, "").replace(/\\/g, "/");
        // Match: "path to [the] workspace root: <path>"
    const m3 = c.match(/path to (the )?workspace root:?\s*(\S+)/i);
    if (m3) return (m3[2] || m3[1] || "").replace(/\\+$/, "").replace(/\\/g, "/");
        // Match: <CurrentWorkingDirectory>path</CurrentWorkingDirectory>
    const m4 = c.match(/<CurrentWorkingDirectory>\s*([^<]+)\s*<\/CurrentWorkingDirectory>/i);
    if (m4) return m4[1].trim().replace(/\\/g, "/");
        // Match: leading Windows path at start of line (e.g., C:\Users\) - broadest, try last
    const m5 = c.match(/^([A-Za-z]:[\\/][^\n]+?)(?:\n|$)/);
    if (m5 && (m5[1].includes("\\") || m5[1].includes("/"))) {
      const p = m5[1].replace(/\\/g, "/");
      const dir = p.lastIndexOf("/");
      if (dir > 2) return p.substring(0, dir); // >2 ensures we have at least C:/something
    }
  }
  return "";
}

export function extractVSContext(messages) {
  return {
    workspace_root: getWorkspaceRoot(messages),
    active_file: (() => {
      for (const m of messages) {
        const c = typeof m.content === "string" ? m.content : "";
        const m2 = c.match(/currently opened file:?\s*(\S+)/i);
        if (m2) return m2[1].replace(/\\/g, "/");
        const m3 = c.match(/active file:?\s*(\S+)/i);
        if (m3) return m3[1].replace(/\\/g, "/");
      }
      return "";
    })(),
    selected_code: (() => {
      for (const m of messages) {
        const c = typeof m.content === "string" ? m.content : "";
        const m2 = c.match(/selected (?:code|text):?\s*\n?```[\w-]*\n?([\s\S]*?)```/i);
        if (m2) return m2[1].trim();
        const m3 = c.match(/<SelectedCode>([\s\S]*?)<\/SelectedCode>/i);
        if (m3) return m3[1].trim();
      }
      return "";
    })(),
  };
}
