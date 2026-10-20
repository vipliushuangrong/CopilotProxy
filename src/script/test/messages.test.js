import test from 'node:test';
import assert from 'node:assert/strict';
import * as pipeline from '../src/message-pipeline.js';
import * as optimizer from '../src/token-optimizer.js';
import * as replay from '../src/reasoning-replay.js';
const call = (id, name = 'read_file') => ({ id, type: 'function', function: { name, arguments: '{ "path": "a" }' } });
const history = [
  { role: 'system', content: 'Caller identity.  \nKeep autonomy unchanged.' },
  { role: 'user', content: [{ type: 'text', text: 'Please continue  \n' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } }] },
  { role: 'assistant', content: '  explanation\n', reasoning_content: 'private\nreasoning', tool_calls: [call('a')] },
  { role: 'tool', tool_call_id: 'a', content: '  result\n\n' },
];
test('OpenAI normalization preserves full history in an independent clone', () => {
  assert.equal(typeof pipeline.normalizeMessages, 'function');
  const before = structuredClone(history), actual = pipeline.normalizeMessages(history);
  assert.deepEqual(actual, before);
  actual[1].content[0].text = 'changed'; assert.deepEqual(history, before);
});
test('nullable native reasoning stays lossless in ordinary history', () => {
  const input = [{ role: 'assistant', content: 'Hello', reasoning_content: null }, { role: 'user', content: 'Continue' }];
  const actual = pipeline.normalizeMessages(input);
  assert.deepEqual(actual, input);
  assert.deepEqual(optimizer.compressHistory(actual, 'off'), input);
  assert.notEqual(actual[0], input[0]);
});
test('native reasoning and object arguments survive deterministic no-ID name association', () => {
  assert.equal(typeof pipeline.normalizeMessages, 'function');
  const input = [{ role: 'assistant', content: '', thinking: 'full reasoning', tool_calls: [
    { function: { index: 0, name: 'read', arguments: { path: 'a' } } },
    { function: { index: 1, name: 'write', arguments: { content: '' } } },
  ] }, { role: 'tool', tool_name: 'write', content: 'written' }, { role: 'tool', tool_name: 'read', content: 'read' }];
  const result = pipeline.normalizeMessages(input, { protocol: 'ollama' });
  assert.deepEqual(result, pipeline.normalizeMessages(input, { protocol: 'ollama' }));
  assert.equal(result[0].reasoning_content, 'full reasoning');
  assert.equal(result[0].tool_calls[0].function.arguments, '{"path":"a"}');
  assert.equal(result[1].tool_call_id, result[0].tool_calls[1].id);
  assert.equal(result[2].tool_call_id, result[0].tool_calls[0].id);
  assert.equal(input[0].tool_calls[0].id, undefined);
});
test('sequential native unnamed results associate without colliding with explicit IDs', () => {
  assert.equal(typeof pipeline.normalizeMessages, 'function');
  const input = [{ role: 'assistant', tool_calls: [call('ollama_2_0')] }, { role: 'tool', tool_call_id: 'ollama_2_0', content: 'ok' },
    { role: 'assistant', tool_calls: [{ function: { name: 'read', arguments: {} } }] }, { role: 'tool', content: 'ok' }];
  const output = pipeline.normalizeMessages(input, { protocol: 'ollama' });
  assert.notEqual(output[2].tool_calls[0].id, 'ollama_2_0');
  assert.equal(output[3].tool_call_id, output[2].tool_calls[0].id);
});
test('invalid exchanges reject instead of stripping history or guessing parallel results', () => {
  assert.equal(typeof pipeline.normalizeMessages, 'function');
  const cases = [
    [{ role: 'assistant', tool_calls: [call('a')] }, { role: 'user', content: 'new turn' }, { role: 'tool', tool_call_id: 'a', content: 'late' }],
    [{ role: 'assistant', tool_calls: [call('a')] }], [{ role: 'tool', tool_call_id: 'a', content: 'orphan' }],
    [{ role: 'assistant', tool_calls: [call('a'), call('a')] }],
    [{ role: 'assistant', tool_calls: [call('a')] }, { role: 'tool', tool_call_id: 'a', content: 'one' }, { role: 'tool', tool_call_id: 'a', content: 'two' }],
    [{ role: 'assistant', tool_calls: [call('a')] }, { role: 'tool', content: 'missing ID' }],
  ];
  for (const input of cases) assert.throws(() => pipeline.normalizeMessages(input), { code: 'invalid_tool_history', status: 400 });
  assert.throws(() => pipeline._stripOrphanedToolCalls(cases[0]), { code: 'invalid_tool_history' });
  assert.throws(() => pipeline._stripAllToolCalls(cases[0]), { code: 'invalid_tool_history' });
  assert.throws(() => pipeline.checkOrphanToolMessage([], cases[2][0]), { code: 'invalid_tool_history' });
  const parallel = [{ role: 'assistant', tool_calls: [{ function: { name: 'read', arguments: {} } }, { function: { name: 'read', arguments: {} } }] }, { role: 'tool', tool_name: 'read', content: 'ambiguous' }];
  assert.throws(() => pipeline.normalizeMessages(parallel, { protocol: 'ollama' }), { code: 'ambiguous_tool_result' });
});
test('invalid message types, roles and reasoning error before forwarding', () => {
  assert.equal(typeof pipeline.normalizeMessages, 'function');
  for (const input of [null, {}, [null], [{ role: 'bogus', content: '' }], [{ role: 'user', content: 5 }], [{ role: 'assistant', reasoning_content: {} }]]) assert.throws(() => pipeline.normalizeMessages(input), { status: 400 });
});
test('invalid content parts and message containers reject instead of leaking malformed history', () => {
  for (const content of [[null], [5], ['text'], [{}], [{ type: 1 }]]) {
    assert.throws(() => pipeline.normalizeMessages([{ role: 'user', content }]), { code: 'invalid_messages', status: 400 });
  }
});
test('off compression preserves full bodies, schema keywords and strict mode', () => {
  const tools = [{ type: 'function', function: { name: 'copy', description: ' Keep  all. ', strict: true, parameters: { type: 'object', $defs: { v: { const: 'copy' } }, properties: { value: { anyOf: [{ $ref: '#/$defs/v' }, { type: ['number', 'null'] }] } }, additionalProperties: false } } }];
  assert.deepEqual(optimizer.compressToolDefinitions(tools), tools);
  assert.deepEqual(optimizer.compressToolDefinitions(tools, 'off'), tools);
  assert.deepEqual(optimizer.compressToolSchema(tools[0].function.parameters), tools[0].function.parameters);
  assert.deepEqual(optimizer.compressHistory(history), history);
  for (const content of [null, '', '  \n  long '.repeat(3000), history[1].content]) assert.deepEqual(optimizer.compressContent(content, 'off'), content);
  const large = '0123456789ABCDEF'.repeat(16384);
  const largeHistory = [{ role: 'assistant', tool_calls: [call('large')] }, { role: 'tool', tool_call_id: 'large', content: large }];
  assert.equal(pipeline.normalizeMessages(optimizer.compressHistory(largeHistory, 'off'))[1].content, large);
  assert.equal(optimizer.compactIdentity('any-model', true), '');
  assert.equal(optimizer.compactToolInstructions('VS'), '');
  assert.equal(optimizer.compactOllamaToolInstructions(tools, 'VS'), '');
  assert.equal(optimizer.compactCodeCompletionPrompt(), '');
});
test('explicit lite changes only function description whitespace; stronger rewriting errors', () => {
  const tools = [{ type: 'function', function: { name: 'read', description: '  Read\n  files. ', parameters: { const: { description: '  literal  ' }, properties: { description: { const: '  exact  ' } } } } }];
  const result = optimizer.compressToolDefinitions(tools, 'lite');
  assert.equal(result[0].function.description, 'Read files.');
  assert.deepEqual(result[0].function.parameters, tools[0].function.parameters);
  assert.equal(tools[0].function.description, '  Read\n  files. ');
  assert.equal(optimizer.compressContent('  Keep\n  text. ', 'lite'), '  Keep\n  text. ');
  for (const level of ['caveman', 'standard', 'aggressive', 'ultra', 'rtk', 'stacked', 'delta', 'bogus']) assert.throws(() => optimizer.compressToolDefinitions(tools, level), { code: 'unsupported_compression' });
});
test('replay never embeds private reasoning or interprets ordinary comments', () => {
  const text = '  answer\n'; assert.equal(replay.embedReasoning(text, 'secret'), text);
  const messages = [{ role: 'assistant', content: '<!--deepseek-copilot=json:eyJ0Ijoic2VjcmV0In0-->' + text }];
  assert.deepEqual(replay.extractReplayedReasoning(messages), { messages, reasoning: null });
});
