import './isolate.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { AcpAgent } from '../src/acp.js';
import { execute } from '../src/cli.js';
import { main } from '../src/index.js';
import { generateStep, hasProviderCredential, resolveProviderRoute } from '../src/providers.js';
import { resolveCallableModel } from '../src/selector.js';
import { marked, memoryIo, readSessions, routed, tempDir } from './helpers.js';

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
      res.end(JSON.stringify({
        id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-third',
        content: [{ type: 'text', text: 'allowed answer' }], stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 2 },
      }));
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
    '/gemini/v1beta/models/gemini-first:generateContent',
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
  }), 0);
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
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: '1', object: 'chat.completion', created: 0, model: 'own',
        choices: [{ index: 0, message: { role: 'assistant', content: 'direct ok' }, finish_reason: 'stop' }],
      }));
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
