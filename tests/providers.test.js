import './isolate.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import http, { createServer } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import test from 'node:test';

import { marked, memoryIo, openaiSse, routed, tempDir } from './helpers.js';
import { main } from '../src/index.js';
import { createFetch, createModel, generateStep, hasProviderCredential, parseRateLimitError, resolveProxyUrl, tryAgainMs } from '../src/providers.js';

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

test('providers that send nothing while thinking are never cut off, and SSE keep-alives keep a stream alive', async (t) => {
  // 1. Silent before headers (thinking before first byte), 2. Headers sent then silent before first chunk, 3. SSE keep-alives.
  const silentBeforeHeaders = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(openaiSse({ id: 'think-1', model: 'm', content: 'thought-before-headers' }));
      }, 150);
    });
  });
  const silentBeforeFirstChunk = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      setTimeout(() => {
        res.end(openaiSse({ id: 'think-2', model: 'm', content: 'thought-after-headers' }));
      }, 150);
    });
  });
  const keepAliveServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'ka', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'alive-' }, finish_reason: null }] })}\n\n`);
      let pings = 0;
      const timer = setInterval(() => {
        pings += 1;
        if (pings < 6) {
          res.write(': keep-alive\n\n');
        } else {
          clearInterval(timer);
          res.write(`data: ${JSON.stringify({ id: 'ka', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } })}\n\n`);
          res.end('data: [DONE]\n\n');
        }
      }, 60);
      res.on('close', () => clearInterval(timer));
    });
  });
  for (const srv of [silentBeforeHeaders, silentBeforeFirstChunk, keepAliveServer]) {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    t.after(() => { srv.closeAllConnections(); return new Promise((resolve) => srv.close(resolve)); });
  }

  for (const [srv, expected, idleMs] of [
    [silentBeforeHeaders, 'thought-before-headers', 60],
    [silentBeforeFirstChunk, 'thought-after-headers', 60],
    [keepAliveServer, 'alive-ok', 250],
  ]) {
    const result = await generateStep({
      record: routed('ollama/m'),
      config: { provider: { ollama: { baseURL: `http://127.0.0.1:${srv.address().port}/v1` } } },
      messages: [{ role: 'user', content: 'hi' }],
      streamIdleTimeoutMs: idleMs,
    });
    assert.equal(result.text, expected);
  }
});

test('a stream that goes silent after bytes start fails without retry or failover, and leaves the session usable', async (t) => {
  let primaryHits = 0;
  let fallbackHits = 0;
  const silentStreamServer = createServer((req, res) => {
    primaryHits += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (primaryHits === 1 || primaryHits === 2) {
        // Send one chunk so the model has begun answering, then go silent forever.
        res.write(`data: ${JSON.stringify({ id: 'dead', object: 'chat.completion.chunk', created: 1, model: 'fixture/primary', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' }, finish_reason: null }] })}\n\n`);
        return;
      }
      res.end(openaiSse({ id: 'ok', model: 'fixture/primary', content: 'recovered-next-turn' }));
    });
  });
  const fallbackServer = createServer((req, res) => {
    fallbackHits += 1;
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(openaiSse({ id: 'fb', model: 'fixture-fallback', content: 'should-not-be-called' }));
    });
  });
  for (const srv of [silentStreamServer, fallbackServer]) {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    t.after(() => { srv.closeAllConnections(); return new Promise((resolve) => srv.close(resolve)); });
  }

  const fallback = marked(routed('deepseek/fixture-fallback', { pricing: { input_per_1m_tokens: 2, output_per_1m_tokens: 2 } }));
  const config = {
    contextFiles: false,
    provider: {
      openrouter: { baseURL: `http://127.0.0.1:${silentStreamServer.address().port}/v1` },
      deepseek: { baseURL: `http://127.0.0.1:${fallbackServer.address().port}/v1` },
    },
  };

  // Automatic pool: once the primary stream has started answering, going silent must NOT send a second paid request.
  const runIo = memoryIo();
  const runCode = await main(['run', 'hello'], runIo, {
    env: retryEnv,
    loadConfig: async () => config,
    loadCatalog: async () => [fallback, retryRecord],
    generate: (options) => generateStep({ ...options, streamIdleTimeoutMs: 60 }),
  });
  assert.equal(runCode, 1);
  assert.equal(primaryHits, 1);
  assert.equal(fallbackHits, 0);
  assert.match(runIo.output().stderr, /Stream went silent for 60ms/);

  // Chat session: a silent stream fails that turn cleanly and the next turn in the same session succeeds.
  const home = tempDir(t);
  const chatIo1 = memoryIo('first turn\n');
  const chatCode1 = await main(['chat', '-m', retryRecord.miniplayer.id], chatIo1, {
    env: { ...retryEnv, MINIPLAYER_HOME: home },
    loadConfig: async () => config,
    loadCatalog: async () => [retryRecord],
    generate: (options) => generateStep({ ...options, streamIdleTimeoutMs: 60 }),
  });
  assert.equal(chatCode1, 1);
  assert.equal(primaryHits, 2);
  const sessionMatch = chatIo1.output().stderr.match(/^session: (\S+)$/m);
  assert.ok(sessionMatch, chatIo1.output().stderr);

  const chatIo2 = memoryIo('second turn\n');
  const chatCode2 = await main(['chat', '--session', sessionMatch[1]], chatIo2, {
    env: { ...retryEnv, MINIPLAYER_HOME: home },
    loadConfig: async () => config,
    loadCatalog: async () => [retryRecord],
    generate: (options) => generateStep({ ...options, streamIdleTimeoutMs: 5000 }),
  });
  assert.equal(chatCode2, 0, chatIo2.output().stderr);
  assert.equal(chatIo2.output().stdout, 'recovered-next-turn\n');
  assert.equal(primaryHits, 3);
});

test('a connection failure fails over in the automatic pool to the next model', async (t) => {
  // Bind and immediately close a port so connecting to it refuses immediately.
  const closed = createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const deadPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));

  const goodServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(openaiSse({ id: 'ok', model: 'fallback', content: 'from-fallback' }));
    });
  });
  goodServer.listen(0, '127.0.0.1');
  await once(goodServer, 'listening');
  t.after(() => { goodServer.closeAllConnections(); return new Promise((resolve) => goodServer.close(resolve)); });

  const fallback = marked(routed('deepseek/fixture-fallback', { pricing: { input_per_1m_tokens: 2, output_per_1m_tokens: 2 } }));
  const io = memoryIo();
  const code = await main(['run', 'hello'], io, {
    env: retryEnv,
    loadConfig: async () => ({
      provider: {
        openrouter: { baseURL: `http://127.0.0.1:${deadPort}/v1` },
        deepseek: { baseURL: `http://127.0.0.1:${goodServer.address().port}/v1` },
      },
    }),
    loadCatalog: async () => [fallback, retryRecord],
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
    if (status === 200) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(openaiSse({ id: 'fixture', model: requests.at(-1), content: 'ok' }));
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json', ...(after === undefined ? {} : { 'Retry-After': after }) });
    res.end(JSON.stringify({ error: { message } }));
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
    await assert.rejects(model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }));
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

function selfSignedLocalhostCert() {
  const derLen = (n) => {
    if (n < 128) return Buffer.from([n]);
    const bytes = [];
    for (let x = n; x > 0; x >>= 8) bytes.unshift(x & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const der = (tag, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]); };
  const derInt = (buf) => der(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
  const derOid = (nums) => {
    const out = [nums[0] * 40 + nums[1]];
    for (const n of nums.slice(2)) {
      const g = [n & 0x7f];
      for (let x = n >> 7; x > 0; x >>= 7) g.unshift(0x80 | (x & 0x7f));
      out.push(...g);
    }
    return der(0x06, Buffer.from(out));
  };
  const derSeq = (...parts) => der(0x30, ...parts);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algId = derSeq(derOid([1, 2, 840, 10045, 4, 3, 2]));
  const name = derSeq(der(0x31, derSeq(derOid([2, 5, 4, 3]), der(0x0c, Buffer.from('localhost')))));
  const validity = derSeq(der(0x17, Buffer.from('200101000000Z')), der(0x17, Buffer.from('491231235959Z')));
  const basicConstraints = derSeq(derOid([2, 5, 29, 19]), Buffer.from([0x01, 0x01, 0xff]), der(0x04, derSeq(Buffer.from([0x01, 0x01, 0xff]))));
  const san = derSeq(derOid([2, 5, 29, 17]), der(0x04, derSeq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))));
  const tbs = derSeq(
    der(0xa0, derInt(Buffer.from([2]))), derInt(Buffer.from([1])), algId, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, derSeq(basicConstraints, san)),
  );
  const certDer = derSeq(tbs, algId, der(0x03, Buffer.from([0]), crypto.sign('sha256', tbs, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

test('resolveProxyUrl honors HTTP_PROXY, HTTPS_PROXY, and NO_PROXY rules', () => {
  const httpTarget = new URL('http://api.example.com/v1');
  const httpsTarget = new URL('https://api.example.com/v1');

  assert.equal(resolveProxyUrl(httpTarget, {})?.href, undefined);
  assert.equal(resolveProxyUrl(httpTarget, { HTTP_PROXY: 'http://upper:8080', http_proxy: 'http://lower:8080' })?.href, 'http://lower:8080/');
  assert.equal(resolveProxyUrl(httpsTarget, { HTTP_PROXY: 'http://only-http:8080' }), null);
  assert.equal(resolveProxyUrl(httpsTarget, { HTTPS_PROXY: 'proxy.corp:8443' })?.href, 'http://proxy.corp:8443/');
  assert.equal(resolveProxyUrl(httpsTarget, { HTTPS_PROXY: 'http://upper:8080', https_proxy: 'https://lower:8443' })?.href, 'https://lower:8443/');
  assert.throws(() => resolveProxyUrl(httpsTarget, { HTTPS_PROXY: 'socks5://proxy:1080' }), /Unsupported proxy protocol/);

  // NO_PROXY matching: wildcard, domain suffix, port, IPv6, no false substring matches.
  const proxyEnv = { HTTP_PROXY: 'http://p:8080', HTTPS_PROXY: 'http://p:8080' };
  assert.equal(resolveProxyUrl(httpsTarget, { ...proxyEnv, NO_PROXY: '*' }), null);
  assert.equal(resolveProxyUrl(httpsTarget, { ...proxyEnv, NO_PROXY: '.example.com' }), null);
  assert.equal(resolveProxyUrl(new URL('https://example.com/'), { ...proxyEnv, NO_PROXY: '.example.com' }), null);
  assert.equal(resolveProxyUrl(new URL('https://notexample.com/'), { ...proxyEnv, NO_PROXY: '.example.com' })?.href, 'http://p:8080/');
  assert.equal(resolveProxyUrl(new URL('http://localhost:11434/v1'), { ...proxyEnv, no_proxy: 'localhost:11434' }), null);
  assert.equal(resolveProxyUrl(new URL('http://localhost:11435/v1'), { ...proxyEnv, no_proxy: 'localhost:11434' })?.href, 'http://p:8080/');
  assert.equal(resolveProxyUrl(new URL('http://[::1]:8080/v1'), { ...proxyEnv, NO_PROXY: '[::1]:8080' }), null);
});

test('createFetch and generateStep honor HTTP_PROXY and NO_PROXY through a fake HTTP proxy', async (t) => {
  const targetSeen = [];
  const target = createServer((req, res) => {
    targetSeen.push({ url: req.url, auth: req.headers.authorization, proxyAuth: req.headers['proxy-authorization'] });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(openaiSse({ id: 'p1', model: 'm', content: 'via-http-proxy' }));
    });
  });

  const proxySeen = [];
  const proxy = createServer((req, res) => {
    proxySeen.push({ url: req.url, proxyAuth: req.headers['proxy-authorization'] });
    const upstream = new URL(req.url);
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    const fwd = http.request({
      hostname: upstream.hostname, port: upstream.port, path: `${upstream.pathname}${upstream.search}`,
      method: req.method, headers,
    }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    req.pipe(fwd);
  });

  for (const srv of [target, proxy]) {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    t.after(() => { srv.closeAllConnections(); return new Promise((resolve) => srv.close(resolve)); });
  }

  const targetBase = `http://127.0.0.1:${target.address().port}/v1`;
  const proxyUrl = `http://user:s3cr3t@127.0.0.1:${proxy.address().port}`;
  const config = { provider: { deepseek: { baseURL: targetBase } } };

  const proxied = await generateStep({
    record: routed('deepseek/m'),
    config,
    env: { DEEPSEEK_API_KEY: 'api-key', HTTP_PROXY: proxyUrl },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(proxied.text, 'via-http-proxy');
  assert.equal(proxySeen.length, 1);
  assert.equal(proxySeen[0].url, `${targetBase}/chat/completions`);
  assert.equal(proxySeen[0].proxyAuth, `Basic ${Buffer.from('user:s3cr3t').toString('base64')}`);
  assert.equal(targetSeen[0].auth, 'Bearer api-key');

  // NO_PROXY bypasses the proxy completely.
  const direct = await generateStep({
    record: routed('deepseek/m'),
    config,
    env: { DEEPSEEK_API_KEY: 'api-key', HTTP_PROXY: proxyUrl, NO_PROXY: '127.0.0.1' },
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(direct.text, 'via-http-proxy');
  assert.equal(proxySeen.length, 1);
  assert.equal(targetSeen.length, 2);
});

test('createFetch honors HTTPS_PROXY CONNECT tunnels, Proxy-Authorization, NO_PROXY, CONNECT errors, and redirect refusal', async (t) => {
  const { cert, key } = selfSignedLocalhostCert();
  const targetSeen = [];
  const target = https.createServer({ key, cert }, (req, res) => {
    targetSeen.push({ url: req.url, auth: req.headers.authorization, proxyAuth: req.headers['proxy-authorization'] });
    req.resume();
    req.on('end', () => {
      if (req.url === '/redirect') {
        res.writeHead(307, { location: 'https://other.example/' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: hello-https-proxy\n\n');
    });
  });

  const connects = [];
  const openSockets = new Set();
  let rejectWith407 = false;
  const proxy = createServer();
  proxy.on('connect', (req, clientSocket, head) => {
    connects.push({ authority: req.url, proxyAuth: req.headers['proxy-authorization'] });
    openSockets.add(clientSocket);
    clientSocket.once('close', () => openSockets.delete(clientSocket));
    if (rejectWith407) {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    openSockets.add(upstream);
    upstream.once('close', () => openSockets.delete(upstream));
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  for (const srv of [target, proxy]) {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    t.after(() => {
      for (const s of openSockets) s.destroy();
      srv.closeAllConnections();
      return new Promise((resolve) => srv.close(resolve));
    });
  }

  const targetOrigin = `https://127.0.0.1:${target.address().port}`;
  const proxyUrl = `http://alice:p%40ss@127.0.0.1:${proxy.address().port}`;

  // 1. HTTPS request tunnels through CONNECT proxy with Proxy-Authorization stripped before upstream.
  const proxiedFetch = createFetch({ env: { HTTPS_PROXY: proxyUrl }, tlsOptions: { ca: cert } });
  const res = await proxiedFetch(`${targetOrigin}/v1/stream`, { headers: { authorization: 'Bearer secret-token' } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'data: hello-https-proxy\n\n');
  assert.equal(connects.length, 1);
  assert.equal(connects[0].authority, `127.0.0.1:${target.address().port}`);
  assert.equal(connects[0].proxyAuth, `Basic ${Buffer.from('alice:p@ss').toString('base64')}`);
  assert.equal(targetSeen[0].auth, 'Bearer secret-token');
  assert.equal(targetSeen[0].proxyAuth, undefined);

  // 2. Redirects from upstream through a proxy are still refused.
  await assert.rejects(proxiedFetch(`${targetOrigin}/redirect`), /Redirect is not allowed/);

  // 3. NO_PROXY bypasses the CONNECT proxy and connects directly over TLS.
  const bypassFetch = createFetch({ env: { HTTPS_PROXY: proxyUrl, NO_PROXY: '127.0.0.1' }, tlsOptions: { ca: cert } });
  const directRes = await bypassFetch(`${targetOrigin}/v1/direct`);
  assert.equal(await directRes.text(), 'data: hello-https-proxy\n\n');
  assert.equal(connects.length, 2); // unchanged from #1 + #2

  // 4. Non-200 CONNECT response (e.g. 407) surfaces a clear error.
  rejectWith407 = true;
  await assert.rejects(proxiedFetch(`${targetOrigin}/v1/stream`), /Proxy CONNECT failed: HTTP 407/);
});
