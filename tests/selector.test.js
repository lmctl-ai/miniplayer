import './isolate.js';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { loadCatalog } from '../src/catalog.js';
import { createModel, resolveProviderRoute } from '../src/providers.js';
import { resolveCallableModel } from '../src/selector.js';
import { routed } from './helpers.js';

const fixturePath = fileURLToPath(new URL('./fixtures/catalog.json', import.meta.url));

test('an unlisted deepseek model resolves to the compatible provider and direct model id', async () => {
  const records = await loadCatalog(fixturePath);
  const result = resolveCallableModel(records, 'deepseek/deepseek-flash');
  assert.equal(result.passthrough, true);
  assert.equal(result.record.provider, 'deepseek');
  assert.equal(result.record.vendor_model_id, 'deepseek-flash');

  const route = resolveProviderRoute(result.record, {}, { DEEPSEEK_API_KEY: 'metered-key' });
  assert.equal(route.kind, 'openai-compatible');
  assert.equal(route.baseURL, 'https://api.deepseek.com');
  assert.equal(route.apiKey, 'metered-key');
  assert.equal(route.modelId, 'deepseek-flash');

  const model = createModel(result.record, {}, { DEEPSEEK_API_KEY: 'metered-key' });
  assert.equal(model.provider, 'deepseek.chat');
  assert.equal(model.modelId, 'deepseek-flash');
});

test('aliases resolve before direct provider passthrough', async () => {
  const records = await loadCatalog(fixturePath);
  const result = resolveCallableModel(records, 'fast-default', {
    'fast-default': 'deepseek/deepseek-flash',
  });
  assert.equal(result.selector, 'deepseek/deepseek-flash');
  assert.equal(result.record.vendor_model_id, 'deepseek-flash');
});

test('ollama passthrough accepts colon-bearing local model ids', async () => {
  const records = await loadCatalog(fixturePath);
  const result = resolveCallableModel(records, 'ollama/qwen2.5:14b');
  assert.equal(result.passthrough, true);
  assert.equal(result.record.provider, 'ollama');
  assert.equal(result.record.vendor_model_id, 'qwen2.5:14b');
});

test('unknown providers and bare ids fail', async () => {
  const records = await loadCatalog(fixturePath);
  assert.throws(
    () => resolveCallableModel(records, 'unknown-provider/model'),
    /No model matches "unknown-provider\/model": unknown provider "unknown-provider"/,
  );
  assert.throws(
    () => resolveCallableModel(records, 'unknown-model'),
    /No model matches "unknown-model": use the full provider\/model id/,
  );
});

test('recognizes only the supported mock model names', () => {
  assert.equal(resolveCallableModel([], 'mock/Echo').record.provider, 'mock');
  assert.equal(resolveCallableModel([], 'mock/Adder').record.vendor_model_id, 'Adder');
  assert.throws(() => resolveCallableModel([], 'mock/Unknown'), /No model matches/);
  assert.throws(() => resolveCallableModel([], 'mock/echo'), /No model matches/);
});

for (const selector of [
  'deepseek/',
  'deepseek//x',
  'DeepSeek/x',
  'deepseek/../../etc',
  'deepseek/ ',
]) {
  test(`rejects unsafe passthrough selector ${JSON.stringify(selector)}`, async () => {
    const records = await loadCatalog(fixturePath);
    assert.throws(
      () => resolveCallableModel(records, selector),
      /No model matches/,
    );
  });
}

test('a bare id fails and suggests up to five full ids, closest first', () => {
  const records = ['openrouter/openai/gpt-5-nano', 'openai/gpt-5-nano', 'openai/gpt-5-nano-2025', 'openrouter/a/gpt-5-nano-x',
    'openrouter/b/gpt-5-nano-y', 'openrouter/c/gpt-5-nano-z', 'anthropic/claude-x'].map((id) => routed(id));
  assert.throws(() => resolveCallableModel(records, 'gpt-5-nano'), (error) => {
    const [, list] = /use the full provider\/model id\. Did you mean: (.*)\?$/.exec(error.message);
    const ids = list.split(', ');
    assert.equal(ids.length, 5);
    assert.deepEqual(ids.slice(0, 2), ['openai/gpt-5-nano', 'openrouter/openai/gpt-5-nano']);
    return true;
  });
  // An alias may still point at a full id.
  assert.equal(resolveCallableModel(records, 'nano', { nano: 'openai/gpt-5-nano' }).selector, 'openai/gpt-5-nano');
});

test('other id fields never select a model', () => {
  const record = routed('openai/gpt-x', { gateway_id: 'x/gate', canonical_slug: 'x-slug', source_model_id: 'x-source' });
  for (const id of ['x/gate', 'x-slug', 'x-source', 'gpt-x']) assert.throws(() => resolveCallableModel([record], id), /No model matches/);
});

test('a catalog without routes says how to refresh it', () => {
  assert.throws(() => resolveCallableModel([{ record_id: 'old', gateway_id: 'a/b' }], 'a/b'), /no miniplayer routes.*MINIPLAYER_PRICE_TTL=0/);
});
