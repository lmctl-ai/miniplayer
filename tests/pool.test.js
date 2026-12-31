import './isolate.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { catalogPool } from '../src/selection.js';
import { generateFromPool, isFailoverError } from '../src/pool.js';
import { main } from '../src/index.js';
import { memoryIo, routed } from './helpers.js';

const priced = (id, input, output, extra = {}) => routed(id, {
  pricing: { input_per_1m_tokens: input, output_per_1m_tokens: output },
  capabilities: { supports_function_calling: true }, ...extra,
});
const selected = (pool) => pool.map(({ selector }) => selector);
const noFetch = () => assert.fail('must not probe a keyed provider');
const env = { OPENAI_API_KEY: 'key-fixture-o', ANTHROPIC_API_KEY: 'key-fixture-a' };
const records = [priced('openai/fixture-a', 2, 4), priced('anthropic/fixture-b', 1, 7)];

test('uses only eligible catalog rows and takes the cheapest per provider, with date then ID ties', async () => {
  const oldRoute = priced('openai/blocked', 0, 0);
  const pool = await catalogPool([
    ...records, priced('openai/only-input-cheap', 0, 10),
    priced('openai/newer-z', 1, 5, { created_unix: 200 }), priced('openai/newer-a', 3, 3, { created_unix: 200 }),
    priced('openai/older', 2, 4, { created_unix: 100 }),
    priced('openai/retired', 0, 0, { deprecation_date: '2026-01-01' }),
    oldRoute, { ...oldRoute, miniplayer: null, blocked: { replacement: 'openai/newer-a' } },
    priced('openai/no-tools', 0, 0, { capabilities: { supports_function_calling: false } }),
    priced('openai/unknown-tools', 0, 0, { capabilities: {} }),
    priced('openai/not-chat', 0, 0, { mode: 'embedding' }),
    priced('openai/no-price', 0, null), priced('openai/unrouted', 0, 0, { miniplayer: null }),
    priced('gemini/no-key', 0, 0),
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

test('authentication errors and cancellation do not fall back', async () => {
  const pool = await catalogPool(records, { env });
  let calls = 0;
  await assert.rejects(generateFromPool(pool, async () => {
    calls += 1;
    throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
  }), /Unauthorized/);
  assert.equal(calls, 1);
  calls = 0;
  const controller = new AbortController();
  await assert.rejects(generateFromPool(pool, async () => {
    calls += 1;
    controller.abort();
    throw new Error('timeout');
  }, { signal: controller.signal }), /abort/i);
  assert.equal(calls, 1);
  assert.equal(isFailoverError({ cause: { response: { status: 429 } } }), true);
  assert.equal(isFailoverError(new DOMException('operation timed out', 'TimeoutError')), true);
  assert.equal(isFailoverError(Object.assign(new Error('Server error'), { statusCode: 500 })), false);
});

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
  assert.equal(await main(['run', '-m', 'openai/fixture-custom', 'hello'], io, {
    env, fetch: noFetch, loadConfig: async () => ({}), loadCatalog: async () => records,
    generate: async ({ record }) => record.miniplayer.id,
  }), 0);
  assert.deepEqual(io.output(), { stdout: 'openai/fixture-custom', stderr: '' });
});
