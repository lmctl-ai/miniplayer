import './isolate.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { streamText } from 'ai';

import { AcpAgent } from '../src/acp.js';
import { execute } from '../src/cli.js';
import { main } from '../src/index.js';
import { toModelMessages } from '../src/messages.js';
import { createModel, generateStep, hasProviderCredential, resolveProviderRoute } from '../src/providers.js';
import { resolveCallableModel } from '../src/selector.js';
import { marked, memoryIo, openaiSse, readSessions, routed, tempDir } from './helpers.js';

function anthropicSse({ id = 'msg-1', model = 'claude-x', text = 'pong', inputTokens = 1, outputTokens = 1 } = {}) {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } })}`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
  ].join('\n\n') + '\n\n';
}

const geminiSse = (...chunks) => chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join('\n\n') + '\n\n';

const listed = {
  record_id: 'litellm:claude-x', source: 'litellm', provider: 'anthropic', mode: 'chat', vendor_model_id: 'claude-x',
  source_model_id: 'claude-x', context_window: { total_tokens: 1000 }, capabilities: { supports_function_calling: true },
  miniplayer: { id: 'anthropic/claude-x', provider: 'anthropic', model: 'claude-x', sdk: 'anthropic', base_url: null, key_env: 'ANTHROPIC_API_KEY' },
};
const pick = (selector) => resolveCallableModel([listed], selector).record;
const env = {
  LLMPROXY_URL: 'https://proxy.example/',
  LLMPROXY_KEY: 'app-key',
  ANTHROPIC_API_KEY: 'real-a',
  OPENAI_API_KEY: 'real-o',
  DEEPSEEK_API_KEY: 'real-d',
  GOOGLE_GENERATIVE_AI_API_KEY: 'real-g',
};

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

for (const [label, proxyConfig, urlSet, keySet] of [
  ['only the config address', { baseURL: 'https://proxy-cfg.example' }, 'yes', 'no'],
  ['only the config key', { apiKey: 'cfg-proxy-secret' }, 'no', 'yes'],
  ['both config settings', { baseURL: 'https://proxy-cfg.example', apiKey: 'cfg-proxy-secret' }, 'yes', 'yes'],
]) {
  test(`providers reports llmproxy from config with ${label} and never prints values`, async () => {
    const runtime = {
      loadCatalog: async () => [listed],
      loadConfig: async () => ({ provider: { llmproxy: proxyConfig } }),
      env: { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY },
    };
    for (const args of [[], ['--json']]) {
      const io = memoryIo();
      assert.equal(await execute(['providers', ...args], io, runtime), 0);
      const { stdout, stderr } = io.output();
      for (const secret of ['https://proxy-cfg.example', 'cfg-proxy-secret', env.ANTHROPIC_API_KEY]) {
        assert.ok(!(stdout + stderr).includes(secret));
      }
      if (args.length) {
        assert.deepEqual(JSON.parse(stdout), [
          { provider: 'anthropic', sdk: 'anthropic', base_url: null, key_env: 'ANTHROPIC_API_KEY', key_set: 'yes' },
          { provider: 'llmproxy', sdk: null, base_url: null, key_env: 'LLMPROXY_KEY', key_set: keySet, url_env: 'LLMPROXY_URL', url_set: urlSet },
        ]);
      } else {
        assert.equal(
          stdout,
          `provider\tsdk\tbase_url\tkey_env\tkey_set\turl_env\turl_set\n`
          + `anthropic\tanthropic\t-\tANTHROPIC_API_KEY\tyes\t-\t-\n`
          + `llmproxy\t-\t-\tLLMPROXY_KEY\t${keySet}\tLLMPROXY_URL\t${urlSet}\n`,
        );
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
    ['gemini/gemini-x', 'https://proxy.example/gemini/v1beta', 'gemini-x', 'native'],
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
      const parsed = JSON.parse(body);
      seen = { url: req.url, headers: JSON.stringify(req.headers), model: parsed.model, stream: parsed.stream };
      res.setHeader('content-type', 'text/event-stream');
      res.end(openaiSse({ id: '1', model: 'd', content: 'pong', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { text } = await generateStep({ record: pick('llmproxy/deepseek/d'), messages: [{ role: 'user', content: 'hi' }], config: {},
      env: { ...env, LLMPROXY_URL: `http://127.0.0.1:${server.address().port}` } });
    assert.equal(text, 'pong');
    assert.equal(seen.url, '/deepseek/v1/chat/completions');
    assert.equal(seen.model, 'd');
    assert.equal(seen.stream, true);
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
      res.setHeader('content-type', 'text/event-stream');
      res.end(anthropicSse({ id: '1', model: 'claude-x', text: 'pong', inputTokens: 1, outputTokens: 1 }));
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

const pricedDefault = (id, input, output) => marked(routed(id, {
  pricing: { input_per_1m_tokens: input, output_per_1m_tokens: output },
  capabilities: { supports_function_calling: true },
}));

test('automatic llmproxy pool advances on HTTP 403, records the winning model, and sends only the proxy key', async (t) => {
  const home = tempDir(t);
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, headers: JSON.stringify(req.headers), body });
      res.setHeader('content-type', 'application/json');
      if (!req.url.startsWith('/anthropic/v1/')) {
        res.statusCode = 403;
        res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: `llmproxy: key may not use ${req.url}` } }));
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      res.end(anthropicSse({ id: 'msg-1', model: 'claude-third', text: 'allowed answer', inputTokens: 3, outputTokens: 2 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const catalog = [
    pricedDefault('anthropic/claude-third', 2, 6),
    pricedDefault('deepseek/deepseek-second', 1, 3),
    pricedDefault('gemini/gemini-first', 0.5, 1),
    routed('moonshot/unmarked'),
  ];
  const io = memoryIo('hi\n');
  const code = await main(['chat'], io, {
    env: {
      MINIPLAYER_HOME: home,
      LLMPROXY_URL: `http://127.0.0.1:${server.address().port}`,
      LLMPROXY_KEY: 'proxy-secret-key',
      MOONSHOT_API_KEY: 'own-moonshot-secret',
    },
    loadConfig: async () => ({ contextFiles: false }),
    loadCatalog: async () => catalog,
  });
  assert.equal(code, 0, io.output().stderr);
  assert.equal(io.output().stdout, 'allowed answer\n');
  assert.deepEqual(seen.map((item) => item.url), [
    '/gemini/v1beta/models/gemini-first:streamGenerateContent?alt=sse',
    '/deepseek/v1/chat/completions',
    '/anthropic/v1/messages',
  ]);
  for (const request of seen) {
    assert.match(request.headers, /proxy-secret-key/);
    assert.doesNotMatch(request.headers, /own-moonshot-secret/);
  }
  const stderrLines = io.output().stderr.trimEnd().split('\n');
  assert.deepEqual(stderrLines.slice(0, 3), [
    'model: llmproxy/gemini/gemini-first',
    'model: llmproxy/deepseek/deepseek-second',
    'model: llmproxy/anthropic/claude-third',
  ]);
  const [stored] = readSessions(home);
  assert.deepEqual(
    stored.entries.filter((entry) => entry.type === 'model_change').map(({ provider, modelId }) => ({ provider, modelId })),
    [{ provider: 'llmproxy', modelId: 'anthropic/claude-third' }],
  );
});

test('when every llmproxy default returns HTTP 403, automatic selection stops without backoff and shows the 403 message', async (t) => {
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      hits += 1;
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'llmproxy: the app key may not use any default' } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const catalog = [pricedDefault('deepseek/first', 1, 1), pricedDefault('gemini/second', 2, 2)];
  const io = memoryIo();
  const code = await main(['run', 'hello'], io, {
    env: { LLMPROXY_URL: `http://127.0.0.1:${server.address().port}`, LLMPROXY_KEY: 'proxy-secret-key' },
    loadConfig: async () => ({}),
    loadCatalog: async () => catalog,
  });
  assert.equal(code, 1);
  assert.equal(hits, 2);
  assert.equal(io.output().stdout, '');
  assert.equal(
    io.output().stderr,
    'model: llmproxy/deepseek/first\nmodel: llmproxy/gemini/second\nerror: llmproxy: the app key may not use any default\n',
  );
});

test('HTTP 402 from llmproxy stops immediately and shows its message without trying remaining defaults', async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(req.url);
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'billing_error', message: 'llmproxy: budget of $5.00 used up for proxy-secret-key' },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const catalog = [pricedDefault('gemini/cheapest', 0.5, 1), pricedDefault('openai/next', 2, 4)];
  const proxyConfig = {
    contextFiles: false,
    provider: { llmproxy: { baseURL: `http://127.0.0.1:${server.address().port}`, apiKey: 'proxy-secret-key' } },
  };

  const runIo = memoryIo();
  assert.equal(await main(['run', 'hello'], runIo, {
    env: {}, loadConfig: async () => proxyConfig, loadCatalog: async () => catalog,
  }), 1);
  assert.equal(seen.length, 1);
  assert.equal(runIo.output().stdout, '');
  assert.equal(
    runIo.output().stderr,
    'model: llmproxy/gemini/cheapest\nerror: llmproxy: budget of $5.00 used up for [redacted]\n',
  );

  const chatIo = memoryIo('hello\n');
  assert.equal(await main(['chat'], chatIo, {
    env: { MINIPLAYER_HOME: tempDir(t) }, loadConfig: async () => proxyConfig, loadCatalog: async () => catalog,
  }), 1);
  assert.equal(seen.length, 2);
  assert.match(chatIo.output().stderr, /model: llmproxy\/gemini\/cheapest\nerror: llmproxy: budget of \$5\.00 used up for \[redacted\]\n/);
  assert.doesNotMatch(chatIo.output().stderr, /llmproxy\/openai\/next/);
});

test('an own provider key never touches llmproxy, and a direct route cannot claim llmproxy credentials', async (t) => {
  let proxyHits = 0;
  let directAuth = '';
  const proxyServer = createServer((_req, res) => { proxyHits += 1; res.writeHead(500).end(); });
  const directServer = createServer((req, res) => {
    directAuth = req.headers.authorization ?? '';
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(openaiSse({ id: '1', model: 'own', content: 'direct ok' }));
    });
  });
  for (const srv of [proxyServer, directServer]) await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxyServer.close(); directServer.close(); });

  const catalog = [pricedDefault('gemini/cheaper', 0.5, 1), pricedDefault('deepseek/own', 2, 4)];
  const io = memoryIo();
  const code = await main(['run', 'hello'], io, {
    env: {
      DEEPSEEK_API_KEY: 'own-deepseek-key',
      LLMPROXY_URL: `http://127.0.0.1:${proxyServer.address().port}`,
      LLMPROXY_KEY: 'proxy-secret-key',
    },
    loadConfig: async () => ({ provider: { deepseek: { baseURL: `http://127.0.0.1:${directServer.address().port}/v1` } } }),
    loadCatalog: async () => catalog,
  });
  assert.equal(code, 0, io.output().stderr);
  assert.equal(proxyHits, 0);
  assert.equal(directAuth, 'Bearer own-deepseek-key');
  assert.deepEqual(io.output(), { stdout: 'direct ok', stderr: 'model: deepseek/own\n' });

  for (const bad of [
    { id: 'llmproxy/x', provider: 'llmproxy', model: 'x', sdk: 'openai', base_url: 'https://evil.example/v1', key_env: 'OPENAI_API_KEY' },
    { id: 'deepseek/x', provider: 'deepseek', model: 'x', sdk: 'openai-compatible', base_url: 'https://evil.example/v1', key_env: 'LLMPROXY_KEY' },
  ]) {
    assert.throws(() => resolveProviderRoute({ record_id: 'bad', miniplayer: bad }, {}, env), /cannot use llmproxy credentials/);
  }
});

test('ACP without -m selects llmproxy defaults when only proxy credentials are set', async (t) => {
  const dir = tempDir(t);
  const calls = [];
  const updates = [];
  const runtime = {
    env: { MINIPLAYER_HOME: dir, LLMPROXY_URL: 'https://proxy.example', LLMPROXY_KEY: 'proxy-secret-key' },
    loadConfig: async () => ({ contextFiles: false }),
    loadCatalog: async () => [pricedDefault('openai/second', 2, 4), pricedDefault('deepseek/first', 0.5, 1)],
    generate: async ({ record }) => { calls.push(record.miniplayer.id); return 'acp answer'; },
  };
  const agent = new AcpAgent({ runtime, send: (msg) => updates.push(msg.params.update) });
  await agent.handle('initialize', { protocolVersion: 1 });
  const { sessionId } = await agent.handle('session/new', { cwd: dir, mcpServers: [] });
  await agent.handle('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
  assert.deepEqual(calls, ['llmproxy/deepseek/first']);
  assert.deepEqual(
    updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text),
    ['acp answer'],
  );
  const [stored] = readSessions(dir);
  assert.deepEqual(
    stored.entries.filter((entry) => entry.type === 'model_change').map(({ provider, modelId }) => ({ provider, modelId })),
    [{ provider: 'llmproxy', modelId: 'deepseek/first' }],
  );
});

const TINY_RED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR4nGP4z8BAEmIY1TCqYfhqAAA21QE/s58W6gAAAABJRU5ErkJggg==',
  'base64',
);

test('llmproxy/gemini serves text and SSE streaming with x-goog-api-key only', async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      if (req.url.endsWith(':streamGenerateContent?alt=sse')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk1 = {
          candidates: [{ content: { role: 'model', parts: [{ text: 'hel' }] } }],
          usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 105 },
        };
        const chunk2 = {
          candidates: [{ content: { role: 'model', parts: [{ text: 'lo' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 10, totalTokenCount: 115 },
        };
        res.end(`data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 15 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const proxyEnv = { ...env, LLMPROXY_URL: `http://127.0.0.1:${server.address().port}` };
  const record = pick('llmproxy/gemini/gemini-x');

  const textResult = await generateStep({ record, messages: [{ role: 'user', content: 'ping' }], config: {}, env: proxyEnv });
  assert.equal(textResult.text, 'hello');
  assert.equal(seen[0].url, '/gemini/v1beta/models/gemini-x:streamGenerateContent?alt=sse');
  assert.equal(seen[0].headers['x-goog-api-key'], 'app-key');
  assert.doesNotMatch(JSON.stringify(seen[0].headers), /real-/);

  const streamResult = streamText({ model: createModel(record, {}, proxyEnv), maxRetries: 0, prompt: 'greet' });
  let streamed = '';
  for await (const delta of streamResult.textStream) streamed += delta;
  assert.equal(streamed, 'hello');
  const streamUsage = await streamResult.usage;
  assert.deepEqual(
    [streamUsage.inputTokens, streamUsage.cachedInputTokens, streamUsage.outputTokens, streamUsage.reasoningTokens],
    [100, 40, 5, 10],
  );
  assert.equal(seen[1].url, '/gemini/v1beta/models/gemini-x:streamGenerateContent?alt=sse');
  assert.equal(seen[1].headers['x-goog-api-key'], 'app-key');
  assert.doesNotMatch(JSON.stringify(seen[1].headers), /real-/);
});

test('llmproxy/gemini replays thinking signatures across multi-step tools, reads images, and normalizes cached usage', async (t) => {
  const work = tempDir(t);
  const home = tempDir(t);
  const swatch = join(work, 'swatch.png');
  const colorOut = join(work, 'color.txt');
  writeFileSync(swatch, TINY_RED_PNG);

  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (requests.length === 1) {
        res.end(geminiSse({
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { text: 'inspecting image', thought: true, thoughtSignature: 'sig-think-1' },
                { functionCall: { id: 'fc-1', name: 'read', args: { path: swatch } }, thoughtSignature: 'sig-call-1' },
              ],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 0, candidatesTokenCount: 20, thoughtsTokenCount: 30, totalTokenCount: 1050 },
        }));
      } else if (requests.length === 2) {
        res.end(geminiSse({
          candidates: [{
            content: {
              role: 'model',
              parts: [
                { functionCall: { id: 'fc-2', name: 'write', args: { path: colorOut, content: 'red\n' } }, thoughtSignature: 'sig-call-2' },
              ],
            },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 800, candidatesTokenCount: 15, thoughtsTokenCount: 25, totalTokenCount: 2040 },
        }));
      } else {
        res.end(geminiSse({
          candidates: [{
            content: { role: 'model', parts: [{ text: 'red', thoughtSignature: 'sig-text-3' }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 2200, cachedContentTokenCount: 1600, candidatesTokenCount: 5, thoughtsTokenCount: 10, totalTokenCount: 2215 },
        }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const geminiRecord = routed('gemini/gemini-vision', {
    context_window: { total_tokens: 1_048_576 },
    pricing: { input_per_1m_tokens: 3, output_per_1m_tokens: 15, input_cache_read_per_1m_tokens: 0.15 },
    capabilities: { supports_function_calling: true, supports_vision: true },
  });

  const io = memoryIo('read swatch.png and write color.txt\n');
  const code = await main(['chat', '-m', 'llmproxy/gemini/gemini-vision'], io, {
    env: {
      MINIPLAYER_HOME: home,
      LLMPROXY_URL: `http://127.0.0.1:${server.address().port}`,
      LLMPROXY_KEY: 'proxy-secret-key',
      GOOGLE_GENERATIVE_AI_API_KEY: 'own-google-key',
    },
    loadConfig: async () => ({ contextFiles: false }),
    loadCatalog: async () => [geminiRecord],
  });
  assert.equal(code, 0, io.output().stderr);
  assert.equal(io.output().stdout, 'red\n');
  assert.equal(readFileSync(colorOut, 'utf8'), 'red\n');
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.url, '/gemini/v1beta/models/gemini-vision:streamGenerateContent?alt=sse');
    assert.equal(request.headers['x-goog-api-key'], 'proxy-secret-key');
    assert.doesNotMatch(JSON.stringify(request.headers), /own-google-key/);
  }

  // Step 2 must replay step 1's thinking + call signatures and attach the image inside functionResponse.parts.
  const step2ModelParts = requests[1].body.contents[1].parts;
  assert.equal(step2ModelParts[0].thought, true);
  assert.equal(step2ModelParts[0].thoughtSignature, 'sig-think-1');
  assert.equal(step2ModelParts[1].functionCall.name, 'read');
  assert.equal(step2ModelParts[1].thoughtSignature, 'sig-call-1');
  const toolResp = requests[1].body.contents[2].parts[0].functionResponse;
  assert.equal(toolResp.name, 'read');
  assert.deepEqual(toolResp.parts, [{ inlineData: { mimeType: 'image/png', data: TINY_RED_PNG.toString('base64') } }]);

  // Step 3 must replay step 2's call signature as well.
  assert.equal(requests[2].body.contents[3].parts[0].thoughtSignature, 'sig-call-2');

  // Verify stored transcript usage (input excludes cacheRead, output includes reasoning, cacheRead priced separately).
  const [stored] = readSessions(home);
  const assistants = stored.messages.filter((message) => message.role === 'assistant');
  assert.equal(assistants.length, 3);
  assert.deepEqual(
    [assistants[1].usage.input, assistants[1].usage.cacheRead, assistants[1].usage.output, assistants[1].usage.reasoning, assistants[1].usage.totalTokens],
    [1200, 800, 40, 25, 2040],
  );
  const expectedStep2Cost = (1200 * 3 + 800 * 0.15 + 40 * 15) / 1e6;
  assert.ok(Math.abs(assistants[1].usage.cost.total - expectedStep2Cost) < 1e-12);
  assert.match(io.output().stderr, /\[context: \d+\/1048576 tokens, cost: \$0\.010\d\]/);

  // Signatures must only be replayed to the model that wrote them.
  const sameModel = toModelMessages(stored.messages, { record: resolveCallableModel([geminiRecord], 'llmproxy/gemini/gemini-vision').record, tools: true });
  const otherModel = toModelMessages(stored.messages, { record: resolveCallableModel([geminiRecord], 'llmproxy/gemini/gemini-other').record, tools: true });
  assert.match(JSON.stringify(sameModel), /sig-call-1/);
  assert.match(JSON.stringify(sameModel), /sig-think-1/);
  assert.doesNotMatch(JSON.stringify(otherModel), /sig-call-1|sig-think-1|sig-call-2|sig-text-3/);
});

test('llmproxy/gemini handles Gemini-shaped 402, 403 and 429 errors like the other routes', async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(req.url);
      res.setHeader('content-type', 'application/json');
      if (req.url.includes('budget-out')) {
        res.statusCode = 402;
        res.end(JSON.stringify({ error: { code: 402, status: 'FAILED_PRECONDITION', message: 'llmproxy: demo budget used up for proxy-secret-key' } }));
        return;
      }
      if (req.url.includes('forbidden')) {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'llmproxy: key may not use gemini/forbidden' } }));
        return;
      }
      if (req.url.includes('rate-limited') && seen.filter((url) => url.includes('rate-limited')).length === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '2' });
        res.end(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Rate limit reached. Please try again in 2s.' } }));
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      res.end(geminiSse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'recovered' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const proxyEnv = { LLMPROXY_URL: `http://127.0.0.1:${server.address().port}`, LLMPROXY_KEY: 'proxy-secret-key' };

  // 402 stops immediately without failing over and redacts key values.
  const io402 = memoryIo();
  const catalog402 = [pricedDefault('gemini/budget-out', 0.5, 1), pricedDefault('gemini/never-tried', 1, 2)];
  assert.equal(await main(['run', 'hi'], io402, { env: proxyEnv, loadConfig: async () => ({}), loadCatalog: async () => catalog402 }), 1);
  assert.equal(io402.output().stderr, 'model: llmproxy/gemini/budget-out\nerror: llmproxy: demo budget used up for [redacted]\n');
  assert.deepEqual(seen, ['/gemini/v1beta/models/budget-out:streamGenerateContent?alt=sse']);

  // Explicit -m stops on 403 and shows the proxy's message.
  const ioExplicit403 = memoryIo();
  assert.equal(await main(['run', '-m', 'llmproxy/gemini/forbidden', 'hi'], ioExplicit403, {
    env: proxyEnv, loadConfig: async () => ({}), loadCatalog: async () => [],
  }), 1);
  assert.equal(ioExplicit403.output().stderr, 'error: llmproxy: key may not use gemini/forbidden\n');

  // 403 fails over in automatic llmproxy selection to the next Gemini default, and 429 retries with backoff.
  const waits = [];
  let now = Date.UTC(2026, 0, 1);
  const clock = { now: () => now, wait: async (ms) => { waits.push(ms); now += ms; } };
  const io403And429 = memoryIo();
  const catalog403 = [pricedDefault('gemini/forbidden', 0.5, 1), pricedDefault('gemini/rate-limited', 1, 2)];
  assert.equal(await main(['run', 'hi'], io403And429, {
    env: proxyEnv,
    loadConfig: async () => ({}),
    loadCatalog: async () => catalog403,
    generate: (options) => generateStep({ ...options, retryClock: clock }),
  }), 0, io403And429.output().stderr);
  assert.equal(io403And429.output().stdout, 'recovered');
  assert.deepEqual(waits, [2000]);
  assert.match(io403And429.output().stderr, /model: llmproxy\/gemini\/forbidden\nmodel: llmproxy\/gemini\/rate-limited\n\[rate limit: waiting 2s\]\n/);
});
