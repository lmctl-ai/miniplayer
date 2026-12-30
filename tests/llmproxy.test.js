import './isolate.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { execute } from '../src/cli.js';
import { generateStep, hasProviderCredential, resolveProviderRoute } from '../src/providers.js';
import { resolveCallableModel } from '../src/selector.js';
import { memoryIo } from './helpers.js';

const listed = {
  record_id: 'litellm:claude-x', source: 'litellm', provider: 'anthropic', mode: 'chat', vendor_model_id: 'claude-x',
  source_model_id: 'claude-x', context_window: { total_tokens: 1000 }, capabilities: { supports_function_calling: true },
  miniplayer: { id: 'anthropic/claude-x', provider: 'anthropic', model: 'claude-x', sdk: 'anthropic', base_url: null, key_env: 'ANTHROPIC_API_KEY' },
};
const pick = (selector) => resolveCallableModel([listed], selector).record;
const env = { LLMPROXY_URL: 'https://proxy.example/', LLMPROXY_KEY: 'app-key', ANTHROPIC_API_KEY: 'real-a', OPENAI_API_KEY: 'real-o', DEEPSEEK_API_KEY: 'real-d' };

for (const [label, urlSet, keySet] of [
  ['neither variable', 'no', 'no'],
  ['only the address', 'yes', 'no'],
  ['only the key', 'no', 'yes'],
  ['both variables', 'yes', 'yes'],
]) {
  test(`providers reports llmproxy with ${label}`, async () => {
    const runtime = {
      loadCatalog: async () => [listed],
      env: { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY, LLMPROXY_URL: urlSet === 'yes' ? env.LLMPROXY_URL : '',
        LLMPROXY_KEY: keySet === 'yes' ? env.LLMPROXY_KEY : '' },
    };
    const showProxy = urlSet === 'yes' || keySet === 'yes';
    for (const args of [[], ['--json']]) {
      const io = memoryIo();
      assert.equal(await execute(['providers', ...args], io, runtime), 0);
      const { stdout, stderr } = io.output();
      for (const value of Object.values(env)) assert.ok(!(stdout + stderr).includes(value));
      if (args.length) {
        const expected = [{ provider: 'anthropic', sdk: 'anthropic', base_url: null, key_env: 'ANTHROPIC_API_KEY', key_set: 'yes' }];
        if (showProxy) expected.push({ provider: 'llmproxy', sdk: null, base_url: null,
          key_env: 'LLMPROXY_KEY', key_set: keySet, url_env: 'LLMPROXY_URL', url_set: urlSet });
        assert.deepEqual(JSON.parse(stdout), expected);
      } else {
        const lines = ['provider\tsdk\tbase_url\tkey_env\tkey_set', 'anthropic\tanthropic\t-\tANTHROPIC_API_KEY\tyes'];
        if (showProxy) {
          lines[0] += '\turl_env\turl_set';
          lines[1] += '\t-\t-';
          lines.push(`llmproxy\t-\t-\tLLMPROXY_KEY\t${keySet}\tLLMPROXY_URL\t${urlSet}`);
        }
        assert.equal(stdout, `${lines.join('\n')}\n`);
      }
    }
  });
}

test('llmproxy ids use the path of each provider and only the app key', () => {
  for (const [id, baseURL, modelId, kind] of [
    ['openai/gpt-x', 'https://proxy.example/openai/v1', 'gpt-x', 'native'],
    ['anthropic/claude-x', 'https://proxy.example/anthropic/v1', 'claude-x', 'native'],
    ['ollama-cloud/m:1', 'https://proxy.example/ollama/v1', 'm:1', 'openai-compatible'],
    ['deepseek/d', 'https://proxy.example/deepseek/v1', 'd', 'openai-compatible'],
    ['openrouter/z-ai/glm', 'https://proxy.example/openrouter/v1', 'z-ai/glm', 'openai-compatible'],
  ]) {
    const route = resolveProviderRoute(pick(`llmproxy/${id}`), {}, env);
    assert.deepEqual([route.baseURL, route.modelId, route.kind, route.apiKey], [baseURL, modelId, kind, 'app-key'], id);
  }
});

test('llmproxy keeps the catalog facts of the direct model and leaves the direct id alone', () => {
  assert.equal(pick('llmproxy/anthropic/claude-x').context_window.total_tokens, 1000);
  assert.equal(pick('anthropic/claude-x'), listed);
  assert.equal(resolveProviderRoute(listed, {}, env).apiKey, 'real-a');
});

test('llmproxy falls back to config, and never to a provider key', () => {
  const config = { provider: { llmproxy: { baseURL: 'http://localhost:8088', apiKey: 'from-config' }, anthropic: { apiKey: 'direct' } } };
  const record = pick('llmproxy/anthropic/claude-x');
  assert.equal(resolveProviderRoute(record, config, {}).apiKey, 'from-config');
  assert.equal(resolveProviderRoute(record, config, {}).baseURL, 'http://localhost:8088/anthropic/v1');
  assert.equal(hasProviderCredential(record, {}, { ...env, LLMPROXY_KEY: '' }), false);
});

test('llmproxy errors name what is missing', () => {
  const record = pick('llmproxy/anthropic/claude-x');
  assert.throws(() => resolveProviderRoute(record, {}, { LLMPROXY_KEY: 'k' }), /LLMPROXY_URL/);
  for (const bad of ['llmproxy/', 'llmproxy/claude-x', 'llmproxy/anthropic/', 'llmproxy/toString/x', 'llmproxy/groq/x']) {
    assert.throws(() => pick(bad), /Invalid proxy model/, bad);
  }
});

test('a proxied request carries the app key and no provider key', async () => {
  let seen;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen = { url: req.url, headers: JSON.stringify(req.headers), model: JSON.parse(body).model };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: '1', object: 'chat.completion', created: 0, model: 'd', choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { text } = await generateStep({ record: pick('llmproxy/deepseek/d'), messages: [{ role: 'user', content: 'hi' }], config: {},
      env: { ...env, LLMPROXY_URL: `http://127.0.0.1:${server.address().port}` } });
    assert.equal(text, 'pong');
    assert.equal(seen.url, '/deepseek/v1/chat/completions');
    assert.equal(seen.model, 'd');
    assert.match(seen.headers, /Bearer app-key/);
    assert.doesNotMatch(seen.headers, /real-/);
  } finally { server.close(); }
});

test('an Anthropic conversation marks its last message for the prompt cache, a single prompt does not', async () => {
  const bodies = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: '1', type: 'message', role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const step = (messages, tools) => generateStep({ record: pick('llmproxy/anthropic/claude-x'), system: 'be brief', messages, tools, config: {},
      env: { ...env, LLMPROXY_URL: `http://127.0.0.1:${server.address().port}` } });
    const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }];
    const hi = { role: 'user', content: 'hi' };
    const messages = [hi, { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'a', toolName: 'read', input: {} }, { type: 'tool-call', toolCallId: 'b', toolName: 'read', input: {} }] },
      { role: 'tool', content: ['a', 'b'].map((toolCallId) => ({ type: 'tool-result', toolCallId, toolName: 'read', output: { type: 'text', value: toolCallId } })) }];
    const before = structuredClone(messages);
    await step([hi]);
    await step([hi], tools);
    await step(messages, tools);
    assert.deepEqual(messages, before);
    const marks = bodies.map((body) => (JSON.stringify(body).match(/"cache_control":\{"type":"ephemeral"\}/g) ?? []).length);
    assert.deepEqual(marks, [0, 1, 1]);
    assert.ok(bodies[2].messages.at(-1).content.at(-1).cache_control, 'the mark is on the last block');
  } finally { server.close(); }
});
