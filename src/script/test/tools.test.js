import test from 'node:test';
import assert from 'node:assert/strict';
import * as tools from '../src/tool-extractor.js';
import { applyToolDefaults, normalizeToolType } from '../src/tool-schemas.js';
const call = (name, args) => ({ id: 'original-id', type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });

test('valid tool JSON preserves bytes, ID, path aliases and terminal optional fields', () => {
  for (const input of [call('runSubagent', '{ "prompt": "do work", "description": "task" }'), call('vendor_tool', { prompt: 'do work', x: null }), call('read_file', { path: 'C:/workspace/test.js', startLine: 1, endLine: 3 }), call('execute_command', { command: 'echo test', summary: 'test', background: false, id: 'terminal-2', timeout: 0, waitForOutput: false, custom: null })]) {
    assert.deepEqual(tools.normalizeToolCall(input), input);
  }
});
test('current schema missing required values reject without fabricated defaults', () => {
  const definitions = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } } } }];
  assert.throws(() => tools.normalizeToolCall(call('read', {}), { tools: definitions }), { code: 'invalid_tool_arguments', status: 400 });
  assert.throws(() => tools.normalizeToolCall(call('unknown', {}), { tools: definitions }), { code: 'undeclared_tool' });
  assert.deepEqual(applyToolDefaults('read_file', { path: 'a' }), { path: 'a' });
});
test('invalid JSON and missing names error without salvage', () => {
  for (const args of ['{path: a}', 'null', '[]', '"text"']) assert.throws(() => tools.normalizeToolCall(call('read', args)), { code: 'invalid_tool_arguments' });
  assert.throws(() => tools.normalizeToolCall(call('', {})), { code: 'invalid_tool_call' });
});
test('custom tool text input and type stay native', () => {
  const input = { id: 'custom-1', type: 'custom', custom: { name: 'code', input: 'print(1)\n' } };
  assert.deepEqual(normalizeToolType(input), input);
  assert.deepEqual(tools.normalizeToolCall(input), input);
});
test('Markdown, XML and JSON examples never become actions', () => {
  for (const text of ['Example only:\n## `example.txt`\n```text\nhello world\n```', '<tool_call>{"name":"delete_file","arguments":{"path":"a"}}</tool_call>', '```json\n{"name":"create_file","arguments":{"path":"a","content":"x"}}\n```']) {
    assert.deepEqual(tools.extractToolCalls(text, 'C:/workspace'), { content: text, toolCalls: [] });
    assert.equal(tools.hasXMLToolCalls(text), false);
    assert.deepEqual(tools.parseXMLToolCalls(text), []);
  }
});
