import './isolate.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { routed } from './helpers.js';
import { createModel, generateStep, hasProviderCredential } from '../src/providers.js';

test('requires the key a route names before creating a model', () => {
  assert.throws(() => createModel(routed('openrouter/vendor/model'), {}, {}), /Missing API key.*OPENROUTER_API_KEY/);
  assert.equal(createModel(routed('gemini/gemini-3.7-flash'), {}, { GOOGLE_GENERATIVE_AI_API_KEY: 'k' }).modelId, 'gemini-3.7-flash');
});

test('a keyless provider counts as having a credential', () => {
  assert.equal(hasProviderCredential(routed('ollama/qwen2.5:14b'), {}, {}), true);
  assert.equal(hasProviderCredential(routed('moonshot/kimi'), {}, {}), false);
  assert.equal(hasProviderCredential(routed('moonshot/kimi'), { provider: { moonshot: { apiKey: 'config-key' } } }, {}), true);
});

test('a model step passes a finite AbortSignal to the AI SDK call', async () => {
  const result = await generateStep({
    record: routed('ollama/qwen2.5:14b'),
    config: {},
    messages: [{ role: 'user', content: 'hello' }],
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
  assert.equal(result.text, 'ok');
});

test('a step disables SDK retries, sends inert tool definitions, and never stores OpenAI responses', async () => {
  const seen = [];
  const step = (id, extra) => generateStep({
    record: routed(id), config: {}, env: { OPENAI_API_KEY: 'k', OPENROUTER_API_KEY: 'k' }, messages: [], timeoutMs: 0,
    generateText: async (options) => { seen.push(options); return { text: 'ok' }; }, ...extra,
  });
  await step('openai/gpt-6', { tools: [{ name: 'read', description: 'd', parameters: { type: 'object', properties: {} }, execute() {} }] });
  await step('openrouter/openai/gpt-6');
  assert.deepEqual(Object.keys(seen[0].tools), ['read']);
  assert.equal(seen[0].tools.read.execute, undefined);
  assert.deepEqual(seen[0].providerOptions, { openai: { store: false } });
  assert.equal('tools' in seen[1] || 'providerOptions' in seen[1] || 'system' in seen[1], false);
  assert.equal(seen[1].maxOutputTokens, undefined);
  await step('anthropic/new', { record: routed('anthropic/new', { context_window: { output_tokens: 9000 } }), env: { ANTHROPIC_API_KEY: 'k' } });
  assert.equal(seen[2].maxOutputTokens, 9000);
  assert.deepEqual(seen.map(call => call.maxRetries), [0, 0, 0]);
});

test('a redirect fails instead of taking the key to another host', async (t) => {
  let reached = 0;
  const other = createServer((request, response) => { reached += 1; response.end('{}'); });
  const api = createServer((request, response) => { response.writeHead(307, { location: `http://localhost:${other.address().port}/` }).end(); });
  for (const server of [other, api]) await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { other.close(); api.close(); });
  for (const id of ['anthropic/claude-x', 'openai/gpt-x', 'gemini/g', 'deepseek/deepseek-flash']) {
    const record = routed(id);
    const config = { provider: { [record.miniplayer.provider]: { baseURL: `http://127.0.0.1:${api.address().port}/v1` } } };
    const model = createModel(record, config, { [record.miniplayer.key_env]: 'k' });
    await assert.rejects(model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }));
  }
  assert.equal(reached, 0);
});
