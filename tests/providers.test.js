import assert from 'node:assert/strict';
import test from 'node:test';

import { routed } from './helpers.js';
import { createModel, generateOneShot, hasProviderCredential } from '../src/providers.js';

test('requires the key a route names before creating a model', () => {
  assert.throws(() => createModel(routed('openrouter/vendor/model'), {}, {}), /Missing API key.*OPENROUTER_API_KEY/);
  assert.equal(createModel(routed('gemini/gemini-3.7-flash'), {}, { GOOGLE_GENERATIVE_AI_API_KEY: 'k' }).modelId, 'gemini-3.7-flash');
});

test('a keyless provider counts as having a credential', () => {
  assert.equal(hasProviderCredential(routed('ollama/qwen2.5:14b'), {}, {}), true);
  assert.equal(hasProviderCredential(routed('moonshot/kimi'), {}, {}), false);
  assert.equal(hasProviderCredential(routed('moonshot/kimi'), { provider: { moonshot: { apiKey: 'config-key' } } }, {}), true);
});

test('one-shot generation passes a finite AbortSignal to the AI SDK call', async () => {
  const result = await generateOneShot({
    record: routed('ollama/qwen2.5:14b'),
    config: {},
    prompt: 'hello',
    env: { MINIPLAYER_REQUEST_TIMEOUT_MS: '25' },
    generateText: async ({ abortSignal }) => {
      assert.ok(abortSignal instanceof AbortSignal);
      assert.equal(abortSignal.aborted, false);
      await new Promise((resolve) => setTimeout(resolve, 35));
      assert.equal(abortSignal.aborted, true);
      assert.equal(abortSignal.reason.name, 'TimeoutError');
      return { text: 'ok' };
    },
  });
  assert.equal(result, 'ok');
});

test('one-shot metadata preserves provider usage convention and Anthropic cache writes', async () => {
  let metadata;
  await generateOneShot({
    record: routed('anthropic/model'),
    config: {}, env: { ANTHROPIC_API_KEY: 'test-key', MINIPLAYER_REQUEST_TIMEOUT_MS: '1000' },
    prompt: 'hello',
    generateText: async () => ({
      text: 'ok', response: { id: 'anthropic-response' },
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
      providerMetadata: { anthropic: { cacheCreationInputTokens: 7 } },
    }),
    onResult: value => { metadata = value; },
  });
  assert.equal(metadata.usageConvention, 'input-excludes-cache');
  assert.equal(metadata.cacheWriteInputTokens, 7);
});

test('OpenRouter Anthropic rows use the compatible input convention', async () => {
  let metadata;
  await generateOneShot({
    record: routed('openrouter/anthropic/claude'),
    config: {}, env: { OPENROUTER_API_KEY: 'test-key', MINIPLAYER_REQUEST_TIMEOUT_MS: '1000' },
    prompt: 'hello', generateText: async () => ({ text: 'ok', usage: { inputTokens: 2 } }),
    onResult: value => { metadata = value; },
  });
  assert.equal(metadata.usageConvention, 'input-includes-cache');
});

test('direct OpenAI and DeepSeek calls report zero cache writes; routed or unknown ones stay unreported', async () => {
  const run = async (record, env) => {
    let metadata;
    await generateOneShot({ record, config: {}, env: { ...env, MINIPLAYER_REQUEST_TIMEOUT_MS: '1000' }, prompt: 'hello',
      generateText: async () => ({ text: 'ok', usage: { inputTokens: 2 } }), onResult: value => { metadata = value; } });
    return metadata.cacheWriteInputTokens;
  };
  assert.equal(await run(routed('deepseek/deepseek-flash'), { DEEPSEEK_API_KEY: 'k' }), 0);
  assert.equal(await run(routed('openai/gpt-6'), { OPENAI_API_KEY: 'k' }), 0);
  assert.equal(await run(routed('anthropic/m'), { ANTHROPIC_API_KEY: 'k' }), undefined);
  assert.equal(await run(routed('openrouter/openai/gpt-6'), { OPENROUTER_API_KEY: 'k' }), undefined);
});
