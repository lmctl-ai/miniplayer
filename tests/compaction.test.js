import './isolate.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { compactionLimits, contextTokens, contextWindow, estimateTokens, findCut, priceTierTokens, summarize } from '../src/compaction.js';
import { routed } from './helpers.js';

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const answer = (text, extra) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra });
const call = (name, args) => ({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c', name, arguments: args }] });
const result = (text) => ({ role: 'toolResult', toolCallId: 'c', toolName: 't', content: [{ type: 'text', text }] });
const items = (...messages) => messages.map((message, i) => ({ id: `e${i}`, message }));
const usage = (totalTokens) => ({ usage: { totalTokens } });

test('limits scale down with the window, cap at 200k by default, stay below higher price tiers, and respect overrides', () => {
  assert.deepEqual(compactionLimits(1_000_000), { threshold: 200_000, keep: 20_000 });
  assert.deepEqual(compactionLimits(200_000), { threshold: 183_616, keep: 20_000 });
  assert.deepEqual(compactionLimits(8_000), { threshold: 6_000, keep: 3_200 });
  assert.deepEqual(compactionLimits(1_000_000, { thresholdRatio: 0.5 }), { threshold: 500_000, keep: 20_000 });
  assert.deepEqual(compactionLimits(200_000, { thresholdRatio: 0.5 }), { threshold: 100_000, keep: 20_000 });
  assert.deepEqual(compactionLimits(200_000, { thresholdTokens: 1_000, thresholdRatio: 0.5 }), { threshold: 1_000, keep: 400 });

  const vendorTiered = routed('anthropic/tiered', {
    context_window: { total_tokens: 1_000_000 },
    pricing_tiers: [
      { prompt_tokens: { min: 0, max: 100_000 }, input: 0.1, output: 0.5 },
      { prompt_tokens: { min_exclusive: 100_000, max: null }, input: 0.5, output: 2.5 },
    ],
  });
  const scf200k = routed('gemini/tiered', {
    context_window: { total_tokens: 1_048_576 },
    pricing: {
      input_per_1m_tokens: 1.25, output_per_1m_tokens: 10,
      source_cost_fields: { input_cost_per_token_above_200k_tokens: 0.0000025, output_cost_per_token_above_200k_tokens: 0.000015 },
    },
  });
  const scf272k = routed('openai/tiered', {
    context_window: { total_tokens: 1_000_000 },
    pricing: {
      input_per_1m_tokens: 2, output_per_1m_tokens: 8,
      source_cost_fields: { input_cost_per_token_above_272k_tokens: 0.000004 },
    },
  });
  const ttlOnly = routed('anthropic/flat', {
    context_window: { total_tokens: 1_000_000 },
    pricing_tiers: [{ prompt_tokens: null, input: 4, output: 20 }],
    pricing: {
      input_per_1m_tokens: 4, output_per_1m_tokens: 20,
      source_cost_fields: {
        cache_creation_input_token_cost_above_1hr: 0.000008,
        input_cost_per_token_above_100k_tokens_batches: 0.000008,
        input_cost_per_token_above_100k_tokens: 0.000004, // same rate, not higher
      },
    },
  });

  assert.equal(priceTierTokens(vendorTiered), 100_000);
  assert.equal(priceTierTokens(scf200k), 200_000);
  assert.equal(priceTierTokens(scf272k), 272_000);
  assert.equal(priceTierTokens(ttlOnly), undefined);

  assert.deepEqual(compactionLimits(1_000_000, {}, vendorTiered), { threshold: 83_616, keep: 20_000 });
  assert.deepEqual(compactionLimits(1_048_576, {}, scf200k), { threshold: 183_616, keep: 20_000 });
  assert.deepEqual(compactionLimits(1_000_000, {}, scf272k), { threshold: 200_000, keep: 20_000 });
  assert.deepEqual(compactionLimits(1_000_000, {}, ttlOnly), { threshold: 200_000, keep: 20_000 });
  assert.deepEqual(compactionLimits(1_000_000, { thresholdTokens: 350_000 }, vendorTiered), { threshold: 350_000, keep: 20_000 });
  assert.deepEqual(compactionLimits(1_000_000, { thresholdRatio: 0.4 }, vendorTiered), { threshold: 400_000, keep: 20_000 });
});

test('the window comes from the config, then the catalog, then a default', () => {
  const record = routed('ollama/x', { context_window: { total_tokens: null, input_tokens: 7 } });
  assert.equal(contextWindow('ollama/x', record), 7);
  assert.equal(contextWindow('ollama/x', record, { contextWindow: { 'ollama/x': 9 } }), 9);
  assert.equal(contextWindow('ollama/x', routed('ollama/x')), 100_000);
});

test('context size: the last count from the provider plus an estimate of what came after', () => {
  assert.equal(estimateTokens({ role: 'user', content: [{ type: 'image', data: 'x'.repeat(9999) }] }), 1_200);
  const list = items(user('x'.repeat(40)), answer('a', usage(500)), user('y'.repeat(40)));
  assert.equal(contextTokens(list, 4_000), 510);
  assert.equal(contextTokens(items(user('x'.repeat(40))), 4_000), 1_010);
  assert.equal(contextTokens(items(user('x'.repeat(40)), answer('', { ...usage(500), stopReason: 'aborted' }))), 10);
  assert.equal(contextTokens([{ ...list[1], kept: true }, list[2]]), 11, 'a count from before a compaction is stale');
});

test('the cut never separates a result from its call, and may fall inside a long turn', () => {
  const long = 'z'.repeat(400); // 100 tokens
  const list = items(user(long), call('bash', { command: 'a' }), result(long), call('bash', { command: 'b' }), result(long), answer(long));
  assert.equal(findCut(list, 100), 5);
  assert.equal(findCut(list, 150), 5);
  assert.equal(findCut(list, 205), 3);
  assert.equal(findCut(list, 100_000), -1);
  assert.equal(findCut(list, 1, { wholeTurns: true }), -1, 'the only turn is not cut');
  assert.equal(findCut(items(user('a'), answer('b'), user('c'), answer('d')), 1, { wholeTurns: true }), 2);
  assert.equal(findCut(items({ role: 'compactionSummary', summary: 's' }, user(long), answer(long)), 100), 2);
  assert.equal(findCut(items({ role: 'compactionSummary', summary: 's' }, user(long)), 1), -1, 'a summary alone is not summarised again');
});

test('the summary covers what is cut and carries the list of files', async () => {
  let seen;
  const list = items(user('do it'), call('read', { path: 'a' }), result('r'.repeat(3000)), call('edit', { path: 'b', edits: [] }), result('ok'), answer('done'), user('next'));
  const ask = async (request) => { seen = request; return answer(' the summary ', usage(5)); };
  const entry = await summarize({ items: list, cut: 6, previousDetails: { readFiles: ['b', 'z'], modifiedFiles: ['y'] }, window: 100_000, ask });
  assert.deepEqual(entry, {
    summary: 'the summary\n\n<read-files>\na\nz\n</read-files>\n\n<modified-files>\nb\ny\n</modified-files>',
    firstKeptEntryId: 'e6', details: { readFiles: ['a', 'z'], modifiedFiles: ['b', 'y'] }, usage: { totalTokens: 5 },
  });
  assert.match(seen.prompt, /\[Assistant tool calls\]: read\(path="a"\)\n\n\[Tool result\]: r{2000}\n\n\[\.\.\. 1000 more characters truncated\]/);
  assert.doesNotMatch(seen.prompt, /next\n<\/conversation>/);
  await summarize({ items: list, cut: 6, window: 100, ask });
  assert.ok(seen.prompt.startsWith('<conversation>\n[... earlier conversation left out]\n'), 'what a small model cannot read is left out');
  await assert.rejects(summarize({ items: list, cut: 6, window: 100, ask: async () => answer('half', { stopReason: 'length' }) }), /incomplete/);
  await assert.rejects(summarize({ items: list, cut: 6, window: 100, ask: async () => answer('') }), /no summary/);
});
