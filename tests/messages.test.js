import './isolate.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { assistantMessage, contextEntries, modelRef, normalizeUsage, toModelMessages } from '../src/messages.js';
import { routed } from './helpers.js';

const openaiCompatible = routed('deepseek/d');
const anthropic = routed('anthropic/a');
const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const result = (id, content, isError = false) => ({ role: 'toolResult', toolCallId: id, toolName: 'read', content, isError });
const from = (record, content, stopReason = 'stop') => ({ role: 'assistant', ...modelRef(record), content, stopReason });
const call = (id, extra = {}) => ({ type: 'toolCall', id, name: 'read', arguments: { path: 'x' }, ...extra });
const text = (value) => ({ type: 'text', text: value });

test('model fields always join back into the id', () => {
  const ref = modelRef({ miniplayer: { id: 'llmproxy/anthropic/x', sdk: 'anthropic' } });
  assert.deepEqual([ref.provider, ref.model, ref.api], ['llmproxy', 'anthropic/x', 'anthropic-messages']);
});

test('usage is normalised per sdk and priced from the catalog', () => {
  const usage = { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, reasoningTokens: 5 };
  const buckets = (id, metadata) => {
    const { input, output, cacheRead, cacheWrite, totalTokens } = normalizeUsage({ usage, providerMetadata: metadata }, routed(id));
    assert.equal(totalTokens, input + output + cacheRead + cacheWrite);
    return [input, output, cacheRead, cacheWrite];
  };
  assert.deepEqual(buckets('openai/x'), [40, 20, 60, 0]);
  assert.deepEqual(buckets('deepseek/x'), [40, 20, 60, 0]);
  assert.deepEqual(buckets('gemini/x'), [40, 25, 60, 0]);
  assert.deepEqual(buckets('anthropic/x', { anthropic: { cacheCreationInputTokens: 7 } }), [100, 20, 60, 7]);
  const priced = normalizeUsage({ usage }, routed('openai/x', { pricing: { input_per_1m_tokens: 1, output_per_1m_tokens: 10, input_cache_read_per_1m_tokens: null } }));
  assert.ok(Math.abs(priced.cost.total - (40 + 200) / 1e6) < 1e-12);
  assert.equal(normalizeUsage({}, routed('openai/x')).cost.total, 0);

  const tieredRecord = routed('anthropic/t', {
    pricing: { input_per_1m_tokens: null, output_per_1m_tokens: null },
    pricing_tiers: [
      { prompt_tokens: { min: 0, max: 100_000 }, input: 0.1, output: 0.5, cache_read: 0.01, cache_write_5m: 0.125 },
      { prompt_tokens: { min_exclusive: 100_000, max: null }, input: 0.5, output: 2.5, cache_read: 0.05, cache_write_5m: 0.625 },
    ],
  });
  const lowTier = normalizeUsage({ usage: { inputTokens: 50_000, outputTokens: 1_000 } }, tieredRecord);
  assert.ok(Math.abs(lowTier.cost.total - (50_000 * 0.1 + 1_000 * 0.5) / 1e6) < 1e-12);
  const highTier = normalizeUsage({ usage: { inputTokens: 150_000, outputTokens: 1_000 } }, tieredRecord);
  assert.ok(Math.abs(highTier.cost.total - (150_000 * 0.5 + 1_000 * 2.5) / 1e6) < 1e-12);
});

test('a result becomes a pi assistant message, metadata included', () => {
  const message = assistantMessage({
    finishReason: 'tool-calls', response: { id: 'r1', modelId: 'd-1' },
    content: [
      { type: 'reasoning', text: 'hm', providerMetadata: { anthropic: { signature: 's' } } },
      { type: 'text', text: 'ok' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'read', input: { path: 'x' } },
      { type: 'tool-call', toolCallId: 'c2', toolName: 'read', input: '{"path": ', invalid: true },
    ],
  }, anthropic);
  assert.deepEqual(message.content.slice(0, 3), [
    { type: 'thinking', thinking: 'hm', thinkingSignature: '{"anthropic":{"signature":"s"}}' }, text('ok'), call('c1'),
  ]);
  assert.deepEqual(message.content[3].arguments, {});
  assert.match(message.content[3].argumentsError, /not a JSON object: \{"path": /);
  assert.deepEqual([message.stopReason, message.responseId, message.responseModel, message.api], ['toolUse', 'r1', 'd-1', 'anthropic-messages']);
  assert.equal(assistantMessage({ finishReason: 'length', toolCalls: [{ toolCallId: 'c', toolName: 'read', input: {} }] }, anthropic).stopReason, 'length');
});

test('signatures and reasoning are replayed to the same model only', () => {
  const history = [user('q'), from(anthropic, [{ type: 'thinking', thinking: 'hm', thinkingSignature: '{"anthropic":{"signature":"s"}}' }, call('id:with/odd chars')], 'toolUse'), result('id:with/odd chars', [text('r')])];
  const same = toModelMessages(history, { record: anthropic, tools: true });
  assert.deepEqual(same[1].content[0], { type: 'reasoning', text: 'hm', providerOptions: { anthropic: { signature: 's' } } });
  assert.equal(same[1].content[1].toolCallId, 'id:with/odd chars');
  const other = toModelMessages(history, { record: openaiCompatible, tools: true });
  assert.deepEqual(other[1].content.map((part) => part.type), ['tool-call']);
  assert.match(other[1].content[0].toolCallId, /^call_[0-9a-f]{32}$/);
  assert.equal(other[2].content[0].toolCallId, other[1].content[0].toolCallId);
});

test('failed turns are dropped, unanswered calls are answered and users are merged', () => {
  const messages = toModelMessages([
    user('one'), from(openaiCompatible, [], 'error'), user('two'),
    from(openaiCompatible, [call('a'), call('b')], 'toolUse'), result('a', [text('A')]), result('orphan', [text('?')]), user('three'),
  ], { record: openaiCompatible, tools: true });
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(messages[0].content, 'one\n\ntwo');
  assert.deepEqual(messages[3].content[0], { type: 'tool-result', toolCallId: 'b', toolName: 'read', output: { type: 'error-text', value: 'No result provided' } });
  assert.equal(messages[4].content, 'three');
});

test('images: inside the result for native SDKs, after all results for openai-compatible, omitted without vision', () => {
  const png = { type: 'image', data: 'QUJD', mimeType: 'image/png' };
  const history = (record) => [user('q'), from(record, [call('a'), call('b')], 'toolUse'), result('a', [text('note'), png]), result('b', [text('B')])];
  const native = toModelMessages(history(anthropic), { record: anthropic, tools: true });
  assert.deepEqual(native[2].content[0].output.value[1], { type: 'media', data: 'QUJD', mediaType: 'image/png' });
  const compatible = toModelMessages(history(openaiCompatible), { record: openaiCompatible, tools: true });
  assert.deepEqual(compatible.map((message) => message.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.deepEqual(compatible[4].content[1], { type: 'image', image: 'QUJD', mediaType: 'image/png' });
  const blind = { ...openaiCompatible, capabilities: { supports_vision: false } };
  const omitted = toModelMessages(history(blind), { record: blind, tools: true });
  assert.equal(omitted.length, 4);
  assert.equal(omitted[2].content[0].output.value, 'note\n(tool image omitted: model does not support images)');
});

test('without tools on the request, tool history is plain text', () => {
  const messages = toModelMessages([user('q'), from(openaiCompatible, [text('looking'), call('a')], 'toolUse'), result('a', [text('A')]), user('next')], { record: openaiCompatible, tools: false });
  assert.deepEqual(messages, [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'looking\n\n[Called tool read with {"path":"x"}]' },
    { role: 'user', content: '[Result of tool read]\nA\n\nnext' },
  ]);
});

test('context after a compaction: summary, kept entries without system messages, then the rest', () => {
  const entry = (id, message) => ({ type: 'message', id, message });
  const path = [
    entry('1', user('old')), { type: 'compaction', id: 'c0', summary: 'S0', firstKeptEntryId: '1' }, entry('2', user('dropped')),
    entry('3', user('kept')), entry('4', { role: 'system', content: 's' }), entry('5', from(anthropic, [text('kept reply')])),
    { type: 'compaction', id: 'c1', summary: 'S1', firstKeptEntryId: '3', tokensBefore: 9 }, { type: 'model_change', id: 'm' }, entry('6', user('new')),
    { type: 'context_edit', id: 'e', targetId: '5', replacement: null },
  ];
  assert.deepEqual(contextEntries(path).map((item) => item.id), ['c1', '3', '6']);
  const [summary] = toModelMessages(contextEntries(path).map((item) => item.message), { record: anthropic, tools: true });
  assert.match(summary.content, /^The conversation history before this point was compacted.*<summary>\nS1\n<\/summary>\n\nkept\n\nnew$/s);
});
