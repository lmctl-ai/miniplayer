import './isolate.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { catalogPool } from '../src/selection.js';
import { generateFromPool, isFailoverError } from '../src/pool.js';
import { main } from '../src/index.js';
import { memoryIo, routed, tempDir } from './helpers.js';

const priced = (id, input, output, extra = {}) => routed(id, {
  pricing: { input_per_1m_tokens: input, output_per_1m_tokens: output },
  capabilities: { supports_function_calling: true }, ...extra,
});
const selected = (pool) => pool.map(({ selector }) => selector);
const noFetch = () => assert.fail('must not probe a keyed provider');
const env = { OPENAI_API_KEY: 'key-fixture-o', ANTHROPIC_API_KEY: 'key-fixture-a' };
const records = [priced('openai/fixture-a', 2, 4), priced('anthropic/fixture-b', 1, 7)];

test('uses only eligible catalog rows and takes the cheapest per provider, with date then ID ties', async () => {
  const oldRoute = priced('openai/blocked', 1, 1);
  const pool = await catalogPool([
    ...records, priced('openai/zero-input', 0, 1), priced('openai/zero-output', 1, 0), priced('openai/both-zero', 0, 0),
    priced('openai/newer-z', 1, 5, { created_unix: 200 }), priced('openai/newer-a', 3, 3, { created_unix: 200 }),
    priced('openai/older', 2, 4, { created_unix: 100 }),
    priced('openai/retired', 1, 1, { deprecation_date: '2026-01-01' }),
    oldRoute, { ...oldRoute, miniplayer: null, blocked: { replacement: 'openai/newer-a' } },
    priced('openai/no-tools', 1, 1, { capabilities: { supports_function_calling: false } }),
    priced('openai/unknown-tools', 1, 1, { capabilities: {} }),
    priced('openai/not-chat', 1, 1, { mode: 'embedding' }),
    priced('openai/no-price', 1, null), priced('openai/unrouted', 1, 1, { miniplayer: null }),
    priced('gemini/no-key', 1, 1),
  ], { env, now: Date.parse('2026-02-01'), fetchImpl: noFetch });
  assert.deepEqual(selected(pool), ['openai/newer-a', 'anthropic/fixture-b']);
});

test('keyless routes are probed once per effective endpoint and must list the selected model', async () => {
  const calls = [];
  const opts = {
    env: { ...env, OLLAMA_HOST: 'http://localhost:9' },
    config: { provider: { ollama: { baseURL: 'http://localhost:8/v1/' } } },
    fetchImpl: async (url, options) => {
      calls.push(String(url));
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal);
      return Response.json({ data: [{ id: 'present:latest' }, { id: 'other:tag' }] });
    },
  };
  const local = [priced('ollama/absent', 0, 0), priced('ollama/present', 0, 0), priced('ollama/other:tag', 1, 1)];
  assert.deepEqual(selected(await catalogPool([...local, ...records], opts)), ['ollama/present', ...records.map(record => record.miniplayer.id)]);
  assert.deepEqual(calls, ['http://localhost:8/v1/models']);
  assert.deepEqual(selected(await catalogPool([...local, ...records], { ...opts, fetchImpl: async () => { throw new Error('offline'); } })), records.map(r => r.miniplayer.id));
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
    ...['ETIMEDOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ECONNRESET', 'UND_ERR_SOCKET']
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
    env, loadConfig: async () => ({}), loadCatalog: async () => [...records, cheap],
    generate: async ({ record, tools }) => {
      assert.equal(record, cheap);
      assert.deepEqual(tools, []);
      return answer;
    },
  }), 0);
  assert.deepEqual(io.output(), { stdout: `${answer}\n`, stderr: 'model: openai/no-tools\n' });
});

for (const [args, needsTools] of [[['run', 'hello'], false], [['chat', '--no-tools'], false], [['chat'], true]]) {
  test(`automatic ${args.join(' ')} ${needsTools ? 'requires' : 'does not require'} known tool support`, async t => {
    const io = memoryIo('hello\n');
    const cheap = priced('openai/unknown-tools', 1, 1, { capabilities: {} });
    const calls = [];
    assert.equal(await main(args, io, {
      env: { ...env, MINIPLAYER_HOME: tempDir(t) }, loadConfig: async () => ({ contextFiles: false }),
      loadCatalog: async () => [...records, cheap],
      generate: async ({ record, tools }) => { calls.push([record, tools.length > 0]); return 'ok'; },
    }), 0);
    assert.deepEqual(calls, [[needsTools ? records[0] : cheap, needsTools]]);
  });
}

test('automatic selection with no eligible providers asks for -m without a model request', async () => {
  const io = memoryIo();
  assert.equal(await main(['run', 'hello'], io, {
    env: {}, loadConfig: async () => ({}), loadCatalog: async () => records, generate: noFetch,
  }), 1);
  assert.equal(io.output().stdout, '');
  assert.match(io.output().stderr, /No usable catalog model\. Specify -m\/--model/);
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
