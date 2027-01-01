import './isolate.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { catalogPool } from '../src/selection.js';
import { generateFromPool, isFailoverError } from '../src/pool.js';
import { main } from '../src/index.js';
import { marked, memoryIo, readSessions, routed, tempDir } from './helpers.js';

const priced = (id, input, output, extra = {}) => marked(routed(id, {
  pricing: { input_per_1m_tokens: input, output_per_1m_tokens: output },
  capabilities: { supports_function_calling: true }, ...extra,
}));
const selected = (pool) => pool.map(({ selector }) => selector);
const noFetch = () => assert.fail('must not probe a keyed provider');
const env = { OPENAI_API_KEY: 'key-fixture-o', ANTHROPIC_API_KEY: 'key-fixture-a' };
const records = [priced('openai/fixture-a', 2, 4), priced('anthropic/fixture-b', 1, 7)];

test('uses only marked, routed, unblocked defaults with a key, ordered by price', async () => {
  const oldRoute = priced('openai/blocked', 0, 0);
  const cheaper = routed('openai/unmarked', { pricing: { input_per_1m_tokens: 0, output_per_1m_tokens: 0 } });
  const pool = await catalogPool([
    priced('deepseek/unknown-price', 1, null), ...records.slice().reverse(), cheaper, oldRoute,
    { ...oldRoute, miniplayer: null, blocked: { replacement: 'openai/fixture-a' } },
    priced('gemini/no-key', 1, 1), routed('anthropic/not-routed', { miniplayer: null, default: true }),
  ], { env: { ...env, DEEPSEEK_API_KEY: 'fixture' }, fetchImpl: noFetch });
  assert.deepEqual(selected(pool), ['openai/fixture-a', 'anthropic/fixture-b', 'deepseek/unknown-price']);
});

test('keyless routes use the installed mark or an unambiguous singleton, including an unlisted model', async () => {
  const fallbackRoute = routed('ollama/unmarked');
  const localDefault = priced('ollama/preferred', 0, 0);
  for (const [name, rows, installed, expected] of [
    ['installed mark wins', [fallbackRoute, localDefault], ['other:tag', 'preferred:latest'], ['ollama/preferred']],
    ['missing mark falls back', [localDefault], ['other:tag'], ['ollama/other:tag']],
    ['no local mark falls back', [fallbackRoute], ['other:tag'], ['ollama/other:tag']],
    ['no guessing from multiple models', [fallbackRoute], ['first', 'second'], []],
    ['blocked singleton', [fallbackRoute, { ...localDefault, blocked: {} }], ['preferred:latest'], []],
    ['offline', [localDefault], null, []],
  ]) {
    const calls = [];
    const pool = await catalogPool([...rows, ...records], {
      env: { ...env, OLLAMA_HOST: 'http://localhost:9' },
      config: { provider: { ollama: { baseURL: 'http://localhost:8/v1/' } } },
      fetchImpl: async (url, options) => {
        calls.push([String(url), options.redirect]);
        if (!installed) throw new Error('offline');
        return Response.json({ data: installed.map(id => ({ id })) });
      },
    });
    assert.deepEqual(calls, [['http://localhost:8/v1/models', 'error']], name);
    assert.deepEqual(selected(pool).filter(id => id.startsWith('ollama/')), expected, name);
  }
});

for (const error of [Object.assign(new Error('rate limited'), { statusCode: 429 }), Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' })]) {
  test(`first automatic model falls back on ${error.statusCode ?? error.code} and reports both attempts`, async () => {
    const calls = [];
    const io = memoryIo();
    assert.equal(await main(['run', 'hello'], io, {
      env, loadConfig: async () => ({}), loadCatalog: async () => [...records].reverse(),
      generate: async ({ record }) => { calls.push(record.miniplayer.id); if (calls.length === 1) throw error; return 'ok'; },
    }), 0);
    assert.deepEqual(calls, ['openai/fixture-a', 'anthropic/fixture-b']);
    assert.deepEqual(io.output(), { stdout: 'ok', stderr: 'model: openai/fixture-a\nmodel: anthropic/fixture-b\n' });
  });
}

test('failover requires HTTP 429 or a known pre-send failure', async () => {
  const pool = await catalogPool(records, { env });
  const coded = (code, extra) => Object.assign(new Error(code), { code, ...extra });
  const wrapped = cause => new TypeError('fetch failed', { cause });
  const refused = coded('ECONNREFUSED');
  const reset = coded('ECONNRESET');
  const cases = [
    ['HTTP 429', { statusCode: 429 }, true],
    ['nested HTTP 429', { cause: { response: { status: 429 } } }, true],
    ...['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']
      .map(code => [code, wrapped(coded(code)), true]),
    ['connect ETIMEDOUT', coded('ETIMEDOUT', { syscall: 'connect' }), true],
    ['all addresses failed to connect', wrapped(new AggregateError([refused, coded('ENETUNREACH')])), true],
    ['mixed address failures', wrapped(new AggregateError([refused, reset])), false],
    ['HTTP 401', { statusCode: 401 }, false],
    ['HTTP response already received', { statusCode: 200, cause: refused }, false],
    ['HTTP 500 with a rate-limit message', Object.assign(new Error('rate limit'), { statusCode: 500 }), false],
    ['quota message without HTTP status', new Error('quota exceeded'), false],
    ['ambiguous fetch failure', new TypeError('fetch failed'), false],
    ['total timeout', new DOMException('operation timed out', 'TimeoutError'), false],
    ['abort', new DOMException('operation aborted', 'AbortError'), false],
    ['socket hang-up', new Error('socket hang up'), false],
    ...['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'STREAM_IDLE_TIMEOUT', 'ECONNRESET', 'UND_ERR_SOCKET']
      .map(code => [code, wrapped(coded(code)), false]),
  ];
  for (const [name, error, eligible] of cases) {
    assert.equal(isFailoverError(error), eligible, name);
    const calls = [];
    const result = generateFromPool(pool, async ({ selector }) => {
      calls.push(selector);
      if (calls.length === 1) throw error;
      return 'ok';
    });
    if (eligible) assert.equal(await result, 'ok', name);
    else await assert.rejects(result, actual => actual === error, name);
    assert.deepEqual(calls, selected(pool).slice(0, eligible ? 2 : 1), name);
  }
});

test('cancellation prevents failover even on a retryable error', async () => {
  const pool = await catalogPool(records, { env });
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(generateFromPool(pool, async () => {
    calls += 1;
    controller.abort();
    throw Object.assign(new Error('rate limited'), { statusCode: 429 });
  }, { signal: controller.signal }), /abort/i);
  assert.equal(calls, 1);
});

test('debug logs each automatic attempt and generation receives the injected environment', async () => {
  const io = memoryIo();
  const injected = { ...env, MINIPLAYER_DEBUG: '1' };
  let calls = 0;
  assert.equal(await main(['run', 'hello'], io, {
    env: injected, loadConfig: async () => ({}), loadCatalog: async () => records,
    generate: async ({ env: received }) => {
      assert.equal(received, injected);
      if (++calls === 1) throw Object.assign(new Error('rate limited'), { statusCode: 429 });
      return 'ok';
    },
  }), 0);
  assert.equal(calls, 2);
  assert.equal(io.output().stdout, 'ok');
  assert.deepEqual(io.output().stderr.match(/^debug: trying pool model .*$/gm), [
    'debug: trying pool model "openai/fixture-a"', 'debug: trying pool model "anthropic/fixture-b"',
  ]);
});

test('automatic classify needs no tool support and keeps stdout to one JSON line', async () => {
  const io = memoryIo('Current task is done, with more tasks queued.');
  const cheap = priced('openai/no-tools', 1, 1, { capabilities: { supports_function_calling: false } });
  const answer = '{"label":"task-done","reason":"More tasks remain","confidence":0.9}';
  assert.equal(await main(['classify'], io, {
    env, loadConfig: async () => ({}), loadCatalog: async () => [cheap, records[1]],
    generate: async ({ record, tools }) => {
      assert.equal(record, cheap);
      assert.deepEqual(tools, []);
      return answer;
    },
  }), 0);
  assert.deepEqual(io.output(), { stdout: `${answer}\n`, stderr: 'model: openai/no-tools\n' });
});

for (const [args, needsTools] of [[['run', 'hello'], false], [['chat', '--no-tools'], false], [['chat'], true]]) {
  test(`automatic ${args.join(' ')} ${needsTools ? 'skips' : 'accepts'} a default known not to support tools`, async t => {
    const io = memoryIo('hello\n');
    const cheap = priced('openai/no-tools', 1, 1, { capabilities: { supports_function_calling: false } });
    const calls = [];
    assert.equal(await main(args, io, {
      env: { ...env, MINIPLAYER_HOME: tempDir(t) }, loadConfig: async () => ({ contextFiles: false }),
      loadCatalog: async () => [cheap, records[1]],
      generate: async ({ record, tools }) => { calls.push([record, tools.length > 0]); return 'ok'; },
    }), 0);
    assert.deepEqual(calls, [[needsTools ? records[1] : cheap, needsTools]]);
  });
}

test('no eligible default or no marks produces the same one-line guidance', async () => {
  for (const [env, rows] of [[{}, records], [{ OPENAI_API_KEY: 'fixture' }, [routed('openai/unmarked'), routed('ollama/local')]]]) {
    const io = memoryIo();
    let probes = 0;
    assert.equal(await main(['run', 'hello'], io, {
      env, loadConfig: async () => ({}), loadCatalog: async () => rows, generate: noFetch,
      fetch: async () => { probes++; return Response.json({ data: [{ id: 'local' }] }); },
    }), 1);
    assert.equal(probes, 0);
    assert.equal(io.output().stdout, '');
    assert.match(io.output().stderr, /^[^\n]*Specify -m\/--model;[^\n]*miniplayer models --routed\.\n$/);
  }
});

test('runtime source has no hard-coded real-provider model IDs', () => {
  const dir = new URL('../src/', import.meta.url);
  const realId = /(['"`])((?:openai|anthropic|gemini|google|deepseek|ollama(?:-cloud)?|openrouter|moonshot|mistral|xai|groq|together(?:_ai)?|zai|zhipuai|llmproxy)\/[a-zA-Z0-9_./:-]+)\1/g;
  for (const file of readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.js'))) {
    const source = readFileSync(new URL(file.split('\\').join('/'), dir), 'utf8');
    for (const [, , id] of source.matchAll(realId)) {
      assert.ok(file === 'providers.js' && /\/v1(?:beta)?$/.test(id), `${file} hardcodes ${id}`);
    }
  }
});

test('an explicit selector bypasses filtering and automatic probes', async () => {
  const io = memoryIo();
  const zeroPrice = priced('openai/fixture-custom', 0, 0);
  assert.equal(await main(['run', '-m', 'openai/fixture-custom', 'hello'], io, {
    env, fetch: noFetch, loadConfig: async () => ({}), loadCatalog: async () => [...records, zeroPrice],
    generate: async ({ record }) => record.miniplayer.id,
  }), 0);
  assert.deepEqual(io.output(), { stdout: 'openai/fixture-custom', stderr: '' });
});

test('without direct default keys, uses supported llmproxy defaults in price order from env or config', async () => {
  const oldRoute = priced('openai/blocked', 0, 0);
  const noTools = priced('openai/no-tools', 0.5, 0.5, { capabilities: { supports_function_calling: false } });
  const unproxiedDefault = priced('moonshot/not-proxied', 0, 0);
  const rows = [
    priced('deepseek/unknown-price', 1, null),
    ...records.slice().reverse(),
    priced('gemini/fixture-c', 0.5, 1.5),
    unproxiedDefault,
    routed('openai/unmarked', { pricing: { input_per_1m_tokens: 0, output_per_1m_tokens: 0 } }),
    oldRoute,
    { ...oldRoute, miniplayer: null, blocked: { replacement: 'openai/fixture-a' } },
    noTools,
  ];
  for (const [label, config, proxyEnv] of [
    ['env', {}, { LLMPROXY_URL: 'https://proxy.example', LLMPROXY_KEY: 'proxy-fixture', TOGETHER_API_KEY: 'unrelated-non-default' }],
    ['config', { provider: { llmproxy: { baseURL: 'https://proxy.example', apiKey: 'proxy-fixture' } } }, {}],
    ['mixed', { provider: { llmproxy: { baseURL: 'https://proxy.example' } } }, { LLMPROXY_KEY: 'proxy-fixture' }],
  ]) {
    const withTools = await catalogPool(rows, { config, env: proxyEnv, fetchImpl: noFetch, requireTools: true });
    assert.deepEqual(selected(withTools), [
      'llmproxy/gemini/fixture-c',
      'llmproxy/openai/fixture-a',
      'llmproxy/anthropic/fixture-b',
      'llmproxy/deepseek/unknown-price',
    ], label);
    const withoutTools = await catalogPool(rows, { config, env: proxyEnv, fetchImpl: noFetch, requireTools: false });
    assert.deepEqual(selected(withoutTools)[0], 'llmproxy/openai/no-tools', label);
  }
});

test('incomplete llmproxy settings still report no usable catalog default', async () => {
  for (const [config, partialEnv] of [
    [{}, { LLMPROXY_URL: 'https://proxy.example' }],
    [{}, { LLMPROXY_KEY: 'proxy-fixture' }],
    [{ provider: { llmproxy: { baseURL: 'https://proxy.example' } } }, {}],
    [{ provider: { llmproxy: { apiKey: 'proxy-fixture' } } }, {}],
  ]) {
    const io = memoryIo();
    assert.equal(await main(['run', 'hello'], io, {
      env: partialEnv, loadConfig: async () => config, loadCatalog: async () => records, generate: noFetch,
    }), 1);
    assert.match(io.output().stderr, /^error: No usable catalog default\. Specify -m\/--model;/);
  }
});

test('an own provider key goes first even when a cheaper default could go through llmproxy', async () => {
  for (const [config, mixedEnv] of [
    [{}, { ANTHROPIC_API_KEY: 'own-a', LLMPROXY_URL: 'https://proxy.example', LLMPROXY_KEY: 'proxy-k' }],
    [{ provider: { anthropic: { apiKey: 'own-a' }, llmproxy: { baseURL: 'https://proxy.example', apiKey: 'proxy-k' } } }, {}],
  ]) {
    const pool = await catalogPool(records, { config, env: mixedEnv, fetchImpl: noFetch });
    assert.deepEqual(selected(pool), ['anthropic/fixture-b']);
  }
});

test('environment provider keys win over cheaper config apiKey fallbacks', async () => {
  const config = {
    provider: {
      openai: { apiKey: 'cfg-cheaper-o' },
      anthropic: { apiKey: 'cfg-a' },
      llmproxy: { baseURL: 'https://proxy.example', apiKey: 'proxy-k' },
    },
  };
  const withEnvKey = await catalogPool(records, {
    config, env: { ANTHROPIC_API_KEY: 'env-a' }, fetchImpl: noFetch,
  });
  assert.deepEqual(selected(withEnvKey), ['anthropic/fixture-b']);

  const configOnly = await catalogPool(records, { config, env: {}, fetchImpl: noFetch });
  assert.deepEqual(selected(configOnly), ['openai/fixture-a', 'anthropic/fixture-b']);
});

test('an installed local model wins over config apiKeys and paid llmproxy defaults (price 0 and unknown)', async () => {
  const fallbackRoute = routed('ollama/unmarked');
  const localDefault = priced('ollama/preferred', 0, 0);
  const proxyEnv = { LLMPROXY_URL: 'https://proxy.example', LLMPROXY_KEY: 'proxy-k' };
  const configWithKeys = {
    provider: {
      openai: { apiKey: 'cfg-o' },
      anthropic: { apiKey: 'cfg-a' },
      llmproxy: { baseURL: 'https://proxy.example', apiKey: 'proxy-k' },
    },
  };
  for (const [label, rows, installed, expected] of [
    ['unknown local price vs proxy env', [fallbackRoute, ...records], ['other:tag'], ['ollama/other:tag']],
    ['zero local price vs proxy env', [fallbackRoute, localDefault, ...records], ['other:tag', 'preferred:latest'], ['ollama/preferred']],
    ['unknown local price vs config apiKey', [fallbackRoute, ...records], ['other:tag'], ['ollama/other:tag']],
    ['zero local price vs config apiKey', [fallbackRoute, localDefault, ...records], ['other:tag', 'preferred:latest'], ['ollama/preferred']],
  ]) {
    const pool = await catalogPool(rows, {
      config: label.includes('config apiKey') ? configWithKeys : {},
      env: label.includes('config apiKey') ? {} : proxyEnv,
      fetchImpl: async () => Response.json({ data: installed.map((id) => ({ id })) }),
    });
    assert.deepEqual(selected(pool), expected, label);
  }

  const io = memoryIo();
  const seen = [];
  assert.equal(await main(['run', 'hello'], io, {
    env: {},
    loadConfig: async () => configWithKeys,
    loadCatalog: async () => [fallbackRoute, ...records],
    fetch: async () => Response.json({ data: [{ id: 'other:tag' }] }),
    generate: async ({ record }) => { seen.push(record.miniplayer.id); return 'local ok'; },
  }), 0);
  assert.deepEqual(seen, ['ollama/other:tag']);
  assert.deepEqual(io.output(), { stdout: 'local ok', stderr: 'model: ollama/other:tag\n' });
});

test('HTTP 403 fails over only for llmproxy candidates with a next option, and HTTP 402 never fails over', () => {
  assert.equal(isFailoverError({ statusCode: 403 }, { hasNext: true, proxy: false }), false);
  assert.equal(isFailoverError({ statusCode: 403 }, { hasNext: true, proxy: true }), true);
  assert.equal(isFailoverError({ statusCode: 403 }, { hasNext: false, proxy: true }), false);
  assert.equal(isFailoverError({ statusCode: 402 }, { hasNext: true, proxy: true }), false);
  assert.equal(isFailoverError({ statusCode: 402 }, { hasNext: true, proxy: false }), false);
});

test('automatic chat through llmproxy logs the choice, writes it to the session, and resumes it', async (t) => {
  const home = tempDir(t);
  const proxyEnv = { MINIPLAYER_HOME: home, LLMPROXY_URL: 'https://proxy.example', LLMPROXY_KEY: 'proxy-secret' };
  const calls = [];
  const io = memoryIo('hello\n');
  assert.equal(await main(['chat'], io, {
    env: proxyEnv, loadConfig: async () => ({ contextFiles: false }), loadCatalog: async () => [...records].reverse(),
    generate: async ({ record }) => { calls.push(record.miniplayer.id); return 'first reply'; },
  }), 0);
  assert.equal(io.output().stdout, 'first reply\n');
  assert.match(io.output().stderr, /^model: llmproxy\/openai\/fixture-a\nsession: [^\n]+\n$/);
  const [stored] = readSessions(home);
  assert.deepEqual(
    stored.entries.filter((entry) => entry.type === 'model_change').map(({ provider, modelId }) => ({ provider, modelId })),
    [{ provider: 'llmproxy', modelId: 'openai/fixture-a' }],
  );
  assert.equal(stored.messages.find((m) => m.role === 'assistant').provider, 'llmproxy');
  assert.equal(stored.messages.find((m) => m.role === 'assistant').model, 'openai/fixture-a');

  const resumedIo = memoryIo('again\n');
  assert.equal(await main(['chat', '--session', stored.header.id], resumedIo, {
    env: proxyEnv, loadConfig: async () => ({ contextFiles: false }),
    loadCatalog: async () => [priced('gemini/cheaper', 0.1, 0.1), ...records],
    generate: async ({ record }) => { calls.push(record.miniplayer.id); return 'second reply'; },
  }), 0);
  assert.deepEqual(calls, ['llmproxy/openai/fixture-a', 'llmproxy/openai/fixture-a']);
});
