import './isolate.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';

import { marked, memoryIo, routed, tempDir } from './helpers.js';
import { main } from '../src/index.js';
import { createFetch, createModel, generateStep, hasProviderCredential, parseRateLimitError, tryAgainMs } from '../src/providers.js';

test('requires the key a route names before creating a model', () => {
  assert.throws(() => createModel(routed('openrouter/vendor/model'), {}, {}), /Missing API key.*OPENROUTER_API_KEY/);
  assert.equal(createModel(routed('gemini/gemini-3.7-flash'), {}, { GOOGLE_GENERATIVE_AI_API_KEY: 'k' }).modelId, 'gemini-3.7-flash');
});

test('a keyless provider counts as having a credential', () => {
  assert.equal(hasProviderCredential(routed('ollama/qwen2.5:14b'), {}, {}), true);
  assert.equal(hasProviderCredential(routed('moonshot/kimi'), {}, {}), false);
  assert.equal(hasProviderCredential(routed('moonshot/kimi'), { provider: { moonshot: { apiKey: 'config-key' } } }, {}), true);
});

test('a model step has no default total timeout, and honors an explicit MINIPLAYER_REQUEST_TIMEOUT_MS', async () => {
  const unlimited = await generateStep({
    record: routed('ollama/qwen2.5:14b'),
    config: {},
    messages: [{ role: 'user', content: 'hello' }],
    env: {},
    generateText: async ({ abortSignal }) => {
      assert.ok(abortSignal instanceof AbortSignal);
      assert.equal(abortSignal.aborted, false);
      await new Promise((resolve) => setTimeout(resolve, 35));
      assert.equal(abortSignal.aborted, false);
      return { text: 'slow-ok' };
    },
  });
  assert.equal(unlimited.text, 'slow-ok');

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

test('a dead connection with no first byte fails with UND_ERR_HEADERS_TIMEOUT and fails over in automatic pool, while slow bodies finish', async (t) => {
  const slowBodyServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.flushHeaders();
    setTimeout(() => res.end('slow-body-ok'), 1150);
  });
  const hungServer = createServer(() => { /* never sends headers */ });
  const goodServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'ok', model: 'fallback', choices: [{ index: 0, message: { role: 'assistant', content: 'from-fallback' }, finish_reason: 'stop' }],
      }));
    });
  });
  for (const srv of [slowBodyServer, hungServer, goodServer]) {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    t.after(() => { srv.closeAllConnections(); return new Promise((resolve) => srv.close(resolve)); });
  }

  // Generous first-byte limit (1s) so slow Windows runners easily receive flushed headers, while the 1.15s body still finishes.
  const slowFetch = createFetch({ firstByteTimeoutMs: 1000 });
  const res = await slowFetch(`http://127.0.0.1:${slowBodyServer.address().port}/`);
  assert.equal(await res.text(), 'slow-body-ok');

  // Short limit only against the server that never sends headers.
  await assert.rejects(
    createFetch({ firstByteTimeoutMs: 50 })(`http://127.0.0.1:${hungServer.address().port}/`),
    (error) => error.code === 'UND_ERR_HEADERS_TIMEOUT' && /No response received/.test(error.message),
  );

  const fallback = marked(routed('deepseek/fixture-fallback', { pricing: { input_per_1m_tokens: 2, output_per_1m_tokens: 2 } }));
  const io = memoryIo();
  const code = await main(['run', 'hello'], io, {
    env: retryEnv,
    loadConfig: async () => ({
      provider: {
        openrouter: { baseURL: `http://127.0.0.1:${hungServer.address().port}/v1` },
        deepseek: { baseURL: `http://127.0.0.1:${goodServer.address().port}/v1` },
      },
    }),
    loadCatalog: async () => [fallback, retryRecord],
    generate: (options) => generateStep({
      ...options,
      firstByteTimeoutMs: options.record.miniplayer.id === retryRecord.miniplayer.id ? 50 : 5000,
    }),
  });
  assert.equal(code, 0, io.output().stderr);
  assert.equal(io.output().stdout, 'from-fallback');
  assert.equal(io.output().stderr, 'model: openrouter/fixture/primary\nmodel: deepseek/fixture-fallback\n');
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

async function retryServer(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body).model);
    const { status = 200, after, drop, hold, message = 'provider busy' } = reply(requests.length);
    if (drop) return req.socket.destroy();
    if (hold) return;
    res.writeHead(status, { 'content-type': 'application/json', ...(after === undefined ? {} : { 'Retry-After': after }) });
    res.end(JSON.stringify(status === 200 ? {
      id: 'fixture', model: requests.at(-1), choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    } : { error: { message } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  return { requests, config: { provider: { openrouter: { baseURL }, deepseek: { baseURL } } } };
}

const retryEnv = { OPENROUTER_API_KEY: 'router-fixture', DEEPSEEK_API_KEY: 'deepseek-fixture' };
const retryRecord = marked(routed('openrouter/fixture/primary', { pricing: { input_per_1m_tokens: 1, output_per_1m_tokens: 1 } }));
const fixtureStep = { env: retryEnv, record: retryRecord, messages: [{ role: 'user', content: 'hello' }], timeoutMs: 0 };
function fakeClock() {
  let time = Date.UTC(2026, 0, 1);
  const waits = [];
  return { waits, now: () => time, wait: async (ms, _value, { signal }) => {
    signal.throwIfAborted();
    waits.push(ms);
    time += ms;
  } };
}

test('selected chat model retries 429, 503 and 529 with Retry-After or backoff', async t => {
  const clock = fakeClock();
  const after = new Date(clock.now() + 5700).toUTCString();
  const { requests, config } = await retryServer(t, n => [
    { status: 429, after: '3.7' }, { status: 503, after }, { status: 529 }, {},
  ][n - 1]);
  const io = memoryIo('hello\n');
  assert.equal(await main(['chat', '-m', retryRecord.miniplayer.id], io, {
    env: { ...retryEnv, MINIPLAYER_HOME: tempDir(t) }, loadConfig: async () => ({ ...config, contextFiles: false }),
    loadCatalog: async () => [retryRecord], generate: options => generateStep({ ...options, retryClock: clock }),
  }), 0);
  assert.equal(io.output().stdout, 'ok\n');
  assert.deepEqual(requests, Array(4).fill('fixture/primary'));
  assert.deepEqual(clock.waits, [3700, 1300, 4000]);
});

test('persistent overload stops within one minute and never shortens Retry-After', async t => {
  const clock = fakeClock();
  const { requests, config } = await retryServer(t, () => ({ status: 529, after: '25' }));
  await assert.rejects(generateStep({ ...fixtureStep, config, retryClock: clock }), { statusCode: 529 });
  assert.deepEqual(clock.waits, [25000, 25000]);
  assert.equal(requests.length, 3);
});

test('automatic selection fails over on HTTP 429, then retries 429 and overload on the last model', async t => {
  const clock = fakeClock();
  const { requests, config } = await retryServer(t, n => [
    { status: 429, after: '3.7' }, { status: 429, after: '1' }, { status: 503, after: '2' }, {},
  ][n - 1]);
  const fallback = marked(routed('deepseek/fixture-fallback', { pricing: { input_per_1m_tokens: 2, output_per_1m_tokens: 2 } }));
  const io = memoryIo();
  assert.equal(await main(['run', 'hello'], io, {
    env: retryEnv, loadConfig: async () => config, loadCatalog: async () => [fallback, retryRecord],
    generate: options => generateStep({ ...options, retryClock: clock }),
  }), 0);
  assert.equal(io.output().stdout, 'ok');
  assert.deepEqual(requests, ['fixture/primary', 'fixture-fallback', 'fixture-fallback', 'fixture-fallback']);
  assert.deepEqual(clock.waits, [1000, 2000]);
});

test('automatic selection retries its sole model and preserves a persistent HTTP 429', async t => {
  const clock = fakeClock();
  const { requests, config } = await retryServer(t, () => ({ status: 429, after: '40' }));
  const io = memoryIo();
  assert.equal(await main(['run', 'hello'], io, {
    env: retryEnv, loadConfig: async () => config, loadCatalog: async () => [retryRecord],
    generate: options => generateStep({ ...options, retryClock: clock }),
  }), 1);
  assert.deepEqual(requests, ['fixture/primary', 'fixture/primary']);
  assert.deepEqual(clock.waits, [40000]);
  assert.match(io.output().stderr, /provider busy/);
  assert.doesNotMatch(io.output().stderr, /Provider pool exhausted/);
});

for (const command of ['run', 'classify']) {
  test(`${command} reports a request timeout during a rate-limit wait`, async () => {
    const io = memoryIo('hello');
    let attempts = 0;
    assert.equal(await main([command], io, {
      env: retryEnv, loadConfig: async () => ({ requestTimeoutMs: 50 }), loadCatalog: async () => [retryRecord],
      generate: options => generateStep({ ...options, generateText: async () => {
        attempts++;
        throw Object.assign(new Error('provider busy'), { statusCode: 429 });
      } }),
    }), 1);
    assert.equal(attempts, 1);
    assert.equal(io.output().stdout, '');
    assert.match(io.output().stderr, /Request timed out while waiting for the rate limit\./);
    assert.doesNotMatch(io.output().stderr, /The operation was aborted/);
  });
}

for (const failure of ['reset', 'timeout']) {
  test(`does not retry a ${failure} after the server receives the request`, async t => {
    const clock = fakeClock();
    const controller = new AbortController();
    const { requests, config } = await retryServer(t, () => {
      if (failure === 'reset') return { drop: true };
      controller.abort(new DOMException('request timed out', 'TimeoutError'));
      return { hold: true };
    });
    await assert.rejects(generateStep({ ...fixtureStep, config, signal: controller.signal, retryClock: clock }),
      failure === 'timeout' ? { name: 'TimeoutError' } : /connect|fetch|socket/i);
    assert.equal(requests.length, 1);
    assert.deepEqual(clock.waits, []);
  });
}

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

test('tryAgainMs and parseRateLimitError parse wait durations and single-request TPM overflows', () => {
  assert.equal(tryAgainMs('Please try again in 3.719s.'), 3719);
  assert.equal(tryAgainMs('try again in 12 s'), 12000);
  assert.equal(tryAgainMs('Please try again in 450ms.'), 450);
  assert.equal(tryAgainMs('Please try again in 1m20.5s.'), 80500);
  assert.equal(tryAgainMs('Please try again in 7h12m0s.'), 25_920_000);
  assert.equal(tryAgainMs('rate reached, try again in a minute'), 60000);
  assert.equal(tryAgainMs('try again in another region'), undefined);

  const withinLimit = parseRateLimitError(
    'Rate limit reached on tokens per min (TPM): Limit 4000000, Used 3711563, Requested 536326. Please try again in 3.719s.',
    600_000,
  );
  assert.deepEqual(withinLimit, {
    isTpm: true, limit: 4_000_000, requested: 536_326, retryMs: 3719, requestExceedsLimit: false,
  });

  const overLimit = parseRateLimitError(
    'Rate limit reached on tokens per min (TPM): Limit 400000, Used 0, Requested 536326. Please try again in 80.4s.',
    500_000,
  );
  assert.deepEqual(overLimit, {
    isTpm: true, limit: 400_000, requested: 536_326, retryMs: 80400, requestExceedsLimit: true,
  });

  const proseOver = parseRateLimitError(
    'This request would exceed your rate limit of 50,000 input tokens per minute.',
    65_000,
  );
  assert.equal(proseOver.requestExceedsLimit, true);
  assert.equal(proseOver.limit, 50_000);
});

test('TPM 429 with "try again in N s" waits up to 60s across >3 attempts, floors repeated tiny hints, and refuses multi-minute/daily hints', async (t) => {
  const clock = fakeClock();
  const { requests, config } = await retryServer(t, (n) => [
    { status: 429, message: 'Rate limit reached on tokens per min (TPM): Limit 4000000, Used 3700000, Requested 500000. Please try again in 3.7s.' },
    { status: 429, message: 'Rate limit reached on tokens per min (TPM): Limit 4000000, Used 3650000, Requested 500000. Please try again in 12 s.' },
    { status: 429, message: 'Rate limit reached on tokens per min (TPM): Limit 4000000, Used 3600000, Requested 500000. Please try again in 4.5s.' },
    { status: 429, message: 'Rate limit reached on tokens per min (TPM): Limit 4000000, Used 3900000, Requested 500000. Please try again in 45s.' },
    {},
  ][n - 1]);
  const io = memoryIo('hello\n');
  assert.equal(await main(['chat', '-m', retryRecord.miniplayer.id], io, {
    env: { ...retryEnv, MINIPLAYER_HOME: tempDir(t) },
    loadConfig: async () => ({ ...config, contextFiles: false }),
    loadCatalog: async () => [retryRecord],
    generate: (options) => generateStep({ ...options, retryClock: clock }),
  }), 0, io.output().stderr);
  assert.equal(io.output().stdout, 'ok\n');
  assert.equal(requests.length, 5);
  assert.deepEqual(clock.waits, [3700, 12000, 4500, 45000]);
  assert.deepEqual(
    io.output().stderr.match(/^\[rate limit: .*\]$/gm),
    [
      '[rate limit: tokens per minute reached; waiting 3.7s]',
      '[rate limit: tokens per minute reached; waiting 12s]',
      '[rate limit: tokens per minute reached; waiting 4.5s]',
      '[rate limit: tokens per minute reached; waiting 45s]',
    ],
  );

  for (const longHint of ['6m0s', '86400s', '7h12m0s']) {
    const dailyClock = fakeClock();
    const daily = await retryServer(t, () => ({ status: 429, message: `Rate limit reached. Please try again in ${longHint}.` }));
    await assert.rejects(generateStep({ ...fixtureStep, config: daily.config, retryClock: dailyClock }), { statusCode: 429 });
    assert.deepEqual(dailyClock.waits, [], longHint);
  }

  const tinyClock = fakeClock();
  const tiny = await retryServer(t, () => ({ status: 429, message: 'Rate limit reached. Please try again in 50ms.' }));
  await assert.rejects(generateStep({ ...fixtureStep, config: tiny.config, retryClock: tinyClock }), { statusCode: 429 });
  assert.equal(tinyClock.waits.slice(0, 5).join(','), '250,250,250,8000,10000');
  assert.ok(tiny.requests.length <= 16);
});
