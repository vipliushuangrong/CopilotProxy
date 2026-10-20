import http from "node:http";

export async function upstreamFixture(handler, models = [{ id: "Future:Case", context_window: 8192,
  capabilities: { chat: true, tools: true, thinking: true, vision: true },
  effort: { supported_levels: ["low", "high"], default_level: "low" } }]) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: models })); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    calls.push(data);
    try { await handler(data, res, calls.length); } catch { res.destroy(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, calls,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
export function jsonReply(res, message = { role: "assistant", content: "hello\nworld", reasoning_content: "reason" }, finish = "stop") {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ id: "fixture-id", created: 12345, choices: [{ index: 0, message, finish_reason: finish }],
    usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 } }));
}
export function sseRecord(res, delta, finish_reason = null) {
  res.write(`data: ${JSON.stringify({ id: "fixture-id", created: 12345, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
}
