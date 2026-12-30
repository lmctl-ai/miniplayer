import './isolate.js';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { loadCatalog } from '../src/catalog.js';
import { routed } from './helpers.js';
import { main } from '../src/index.js';
import { createExecutionPlan, generateFromSelection, isFailoverError } from '../src/pool.js';

const fixturePath = fileURLToPath(new URL('./fixtures/catalog.json', import.meta.url));

async function fixtureRecords() {
  return loadCatalog(fixturePath);
}

/** Plan and select in one go, as one turn of the agent does. */
const select = async ({ generate, signal, ...options }) => generateFromSelection({ plan: createExecutionPlan(options), generate, signal });

function memoryIo(input = '') {
  let stdout = '';
  let stderr = '';
  return {
    stdin: Readable.from([input]),
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
    output: () => ({ stdout, stderr }),
  };
}

function builtInCatalogRecords() {
  return ['deepseek/deepseek-chat', 'anthropic/claude-haiku-4-5', 'gemini/gemini-3.7-flash', 'openai/gpt-5-nano', 'moonshot/kimi-k2',
    'ollama/qwen2.5'].map((id) => routed(id));
}

test('random pool selection always picks a member of the configured pool', async () => {
  const records = await fixtureRecords();
  const config = { pool: ['openrouter/vendor/fast', 'openai/unique-model'] };
  for (const random of [() => 0, () => 0.999]) {
    const chosen = await select({
      config,
      records,
      env: { OPENROUTER_API_KEY: 'or-key', OPENAI_API_KEY: 'oa-key' },
      random,
      generate: async ({ record }) => record.record_id,
    });
    assert.ok(['openrouter:vendor/fast', 'litellm:unique-model'].includes(chosen));
  }
});

test('ordered pool always calls its first healthy entry', async () => {
  const records = await fixtureRecords();
  for (const random of [() => 0, () => 0.999]) {
    const calls = [];
    const result = await select({
      config: { pool: ['openrouter/vendor/fast', 'openai/unique-model'], poolOrdered: true },
      records,
      env: { OPENROUTER_API_KEY: 'or-key', OPENAI_API_KEY: 'oa-key' },
      random,
      generate: async ({ record }) => {
        calls.push(record.record_id);
        return 'primary-ok';
      },
    });
    assert.equal(result, 'primary-ok');
    assert.deepEqual(calls, ['openrouter:vendor/fast']);
  }
});

for (const failure of [
  Object.assign(new Error('Too many requests'), { statusCode: 429 }),
  Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
]) {
  test(`ordered pool reaches its second entry after ${failure.code ?? failure.statusCode}`, async () => {
    const records = await fixtureRecords();
    const calls = [];
    const result = await select({
      config: { pool: ['openrouter/vendor/fast', 'openai/unique-model'], poolOrdered: true },
      records,
      env: { OPENROUTER_API_KEY: 'or-key', OPENAI_API_KEY: 'oa-key' },
      generate: async ({ record }) => {
        calls.push(record.record_id);
        if (calls.length === 1) throw failure;
        return 'fallback-ok';
      },
    });
    assert.equal(result, 'fallback-ok');
    assert.deepEqual(calls, ['openrouter:vendor/fast', 'litellm:unique-model']);
  });
}

test('keyless pool entries are skipped before generation', async () => {
  const records = await fixtureRecords();
  const plan = createExecutionPlan({
    config: { pool: ['openrouter/vendor/fast', 'openai/unique-model'] },
    records,
    env: { OPENROUTER_API_KEY: 'or-key' },
  });
  assert.deepEqual(plan.candidates.map(({ selector }) => selector), ['openrouter/vendor/fast']);
  assert.deepEqual(plan.skipped.map(({ selector }) => selector), ['openai/unique-model']);
});

test('ollama is planned without a host or API key', async () => {
  const records = await fixtureRecords();
  const plan = createExecutionPlan({
    config: { pool: ['ollama/qwen2.5:14b'] },
    records,
    env: {},
  });
  assert.deepEqual(plan.candidates.map(({ selector }) => selector), ['ollama/qwen2.5:14b']);
  assert.deepEqual(plan.skipped, []);
});

test('-m bypasses a configured pool entirely', async () => {
  const records = await fixtureRecords();
  const calls = [];
  const result = await select({
    explicitSelector: 'openai/unique-model',
    config: { pool: ['missing-selector'] },
    records,
    env: {},
    generate: async ({ record }) => {
      calls.push(record.record_id);
      return 'forced';
    },
  });
  assert.equal(result, 'forced');
  assert.deepEqual(calls, ['litellm:unique-model']);
});

test('HTTP 429 advances to the next randomized candidate', async () => {
  const records = await fixtureRecords();
  const calls = [];
  const result = await select({
    config: { pool: ['openrouter/vendor/fast', 'openai/unique-model'] },
    records,
    env: { OPENROUTER_API_KEY: 'or-key', OPENAI_API_KEY: 'oa-key' },
    random: () => 0.999,
    generate: async ({ record }) => {
      calls.push(record.record_id);
      if (calls.length === 1) throw Object.assign(new Error('Too many requests'), { statusCode: 429 });
      return 'recovered';
    },
  });
  assert.equal(result, 'recovered');
  assert.deepEqual(calls, ['openrouter:vendor/fast', 'litellm:unique-model']);
});

test('HTTP 401 fails after exactly one provider call with empty stdout', async () => {
  const records = await fixtureRecords();
  const calls = [];
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({ pool: ['openrouter/vendor/fast', 'openai/unique-model'] }),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'or-key', OPENAI_API_KEY: 'oa-key' },
    random: () => 0.999,
    generate: async ({ record }) => {
      calls.push(record.record_id);
      throw Object.assign(new Error('Unauthorized'), { statusCode: 401 });
    },
  });
  assert.equal(exitCode, 1);
  assert.equal(calls.length, 1);
  assert.equal(io.output().stdout, '');
  assert.match(io.output().stderr, /Unauthorized/);
});

test('ECONNREFUSED advances to the next pool candidate and exits 0', async () => {
  const records = await fixtureRecords();
  const calls = [];
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({ pool: ['ollama/qwen2.5:14b', 'openrouter/vendor/fast'] }),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'or-key' },
    random: () => 0.999,
    generate: async ({ record }) => {
      calls.push(record.record_id);
      if (calls.length === 1) throw Object.assign(new Error('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
      return 'fallback-ok';
    },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, ['direct:ollama/qwen2.5:14b', 'openrouter:vendor/fast']);
  assert.equal(io.output().stdout, 'fallback-ok');
  assert.equal(io.output().stderr, '');
});

test('AbortSignal timeout on the primary advances to the second candidate', async () => {
  const records = await fixtureRecords();
  const calls = [];
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({
      pool: ['ollama/qwen2.5:14b', 'openrouter/vendor/fast'],
      poolOrdered: true,
    }),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'or-key' },
    generate: async ({ record }) => {
      calls.push(record.record_id);
      if (calls.length === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return 'fallback-ok';
    },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, ['direct:ollama/qwen2.5:14b', 'openrouter:vendor/fast']);
  assert.equal(io.output().stdout, 'fallback-ok');
  assert.equal(io.output().stderr, '');
});

test('pool skips unresolvable and bare entries', async () => {
  const records = await fixtureRecords();
  const plan = createExecutionPlan({
    config: { pool: ['missing-selector', 'shared', 'openrouter/vendor/fast'] },
    records,
    env: { OPENROUTER_API_KEY: 'or-key' },
  });
  assert.deepEqual(plan.candidates.map(({ selector }) => selector), ['openrouter/vendor/fast']);
  assert.equal(plan.skipped.length, 2);
  assert.match(plan.skipped[0].reason, /No model matches/);
  assert.match(plan.skipped[1].reason, /full provider\/model id/);
});

test('successful config pool warns once about skipped entries', async () => {
  const records = await fixtureRecords();
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({ pool: ['missing-selector', 'openrouter/vendor/fast'] }),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'key' },
    generate: async () => 'ok',
  });
  assert.equal(exitCode, 0);
  assert.equal(io.output().stdout, 'ok');
  assert.match(io.output().stderr, /^warning: config pool skipped: missing-selector \(No model matches/);
  assert.equal(io.output().stderr.trim().split('\n').length, 1);
});

test('ordered pool skips an unresolvable primary, warns, and calls the second entry', async () => {
  const records = await fixtureRecords();
  const io = memoryIo();
  const calls = [];
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({
      pool: ['missing-selector', 'openrouter/vendor/fast'],
      poolOrdered: true,
    }),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'key' },
    generate: async ({ record }) => {
      calls.push(record.record_id);
      return 'fallback-ok';
    },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, ['openrouter:vendor/fast']);
  assert.equal(io.output().stdout, 'fallback-ok');
  assert.match(io.output().stderr, /^warning: config pool skipped: missing-selector/);
});

test('successful built-in pool keeps keyless skips silent without debug mode', async () => {
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({}),
    loadCatalog: async () => builtInCatalogRecords(),
    env: { DEEPSEEK_API_KEY: 'key' },
    generate: async () => 'ok',
  });
  assert.equal(exitCode, 0);
  assert.equal(io.output().stdout, 'ok');
  assert.equal(io.output().stderr, '');
});

test('debug mode identifies the pool model being attempted', async () => {
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({}),
    loadCatalog: async () => builtInCatalogRecords(),
    env: { MINIPLAYER_DEBUG: '1', DEEPSEEK_API_KEY: 'key' },
    generate: async () => 'ok',
  });
  assert.equal(exitCode, 0);
  assert.match(io.output().stderr, /debug: trying pool model "ollama\/qwen2\.5:14b"/);
});

test('injected environment reaches the generation call', async () => {
  const records = await fixtureRecords();
  const env = { OPENROUTER_API_KEY: 'injected-key' };
  let seen;
  await main(['run', '-m', 'openrouter/vendor/fast', 'hello'], memoryIo(), {
    env, loadConfig: async () => ({}), loadCatalog: async () => records, generate: async (options) => { seen = options.env; return 'ok'; },
  });
  assert.equal(seen, env);
});

test('explicit cancellation cannot fail over to another model', async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(select({
    config: { pool: ['ollama/one', 'ollama/two'], poolOrdered: true }, records: [routed('ollama/test')], signal: controller.signal,
    generate: async () => { attempts += 1; controller.abort(); throw new Error('request aborted'); },
  }), /abort/i);
  assert.equal(attempts, 1);
});

test('only rate-limit and connectivity errors qualify for failover', () => {
  assert.equal(isFailoverError(new Error('quota exceeded for this project')), true);
  assert.equal(isFailoverError({ cause: { response: { status: 429 } } }), true);
  assert.equal(isFailoverError(Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })), true);
  assert.equal(isFailoverError(new Error('fetch failed')), true);
  assert.equal(isFailoverError(new DOMException('operation timed out', 'TimeoutError')), true);
  assert.equal(isFailoverError(new DOMException('operation was aborted', 'AbortError')), true);
  assert.equal(isFailoverError(Object.assign(new Error('Unauthorized'), { statusCode: 401 })), false);
  assert.equal(isFailoverError(Object.assign(new Error('Server error'), { statusCode: 500 })), false);
  assert.equal(isFailoverError(new Error('invalid model')), false);
});

test('full keyless pool exhaustion exits 1 and leaves stdout empty', async () => {
  const records = await fixtureRecords();
  const io = memoryIo();
  const exitCode = await main(['run', 'hello'], io, {
    loadConfig: async () => ({ pool: ['openrouter/vendor/fast', 'openai/unique-model'] }),
    loadCatalog: async () => records,
    env: {},
    generate: async () => assert.fail('keyless model must not be called'),
  });
  assert.equal(exitCode, 1);
  assert.equal(io.output().stdout, '');
  assert.match(io.output().stderr, /Provider pool exhausted; tried: none/);
  assert.match(io.output().stderr, /vendor\/fast \(no credential\).*unique-model \(no credential\)/);
});

test('classify uses the pool and preserves its one-line JSON contract', async () => {
  const records = await fixtureRecords();
  const io = memoryIo('Current task is done, with more tasks queued.');
  const exitCode = await main(['classify'], io, {
    loadConfig: async () => ({ pool: ['openrouter/vendor/fast'] }),
    loadCatalog: async () => records,
    env: { OPENROUTER_API_KEY: 'or-key' },
    generate: async () => '{"label":"task-done","reason":"More tasks remain","confidence":0.9}',
  });
  assert.equal(exitCode, 0);
  assert.equal(io.output().stderr, '');
  assert.equal(io.output().stdout, '{"label":"task-done","reason":"More tasks remain","confidence":0.9}\n');
});

test('built-in pool pins ollama first and deepseek second across 200 shuffles', () => {
  const permutations = new Set();
  for (let iteration = 0; iteration < 200; iteration += 1) {
    let state = iteration + 1;
    const random = () => {
      state = (state * 16807) % 2147483647;
      return (state - 1) / 2147483646;
    };
    const plan = createExecutionPlan({
      config: {},
      records: builtInCatalogRecords(),
      env: {
        DEEPSEEK_API_KEY: 'ds-key',
        OPENROUTER_API_KEY: 'or-key',
        OPENAI_API_KEY: 'oa-key',
        ANTHROPIC_API_KEY: 'an-key',
        GOOGLE_GENERATIVE_AI_API_KEY: 'go-key',
        MOONSHOT_API_KEY: 'mo-key',
      },
      random,
    });
    assert.equal(plan.source, 'built-in-pool');
    assert.equal(plan.candidates[0].selector, 'ollama/qwen2.5:14b');
    assert.equal(plan.candidates[1].selector, 'deepseek/deepseek-flash');
    assert.deepEqual(plan.skipped, [], 'every built-in entry resolves');
    permutations.add(plan.candidates.slice(2).map(({ selector }) => selector).join(','));
  }
  assert.ok(permutations.size > 1, 'remaining built-in candidates should be shuffled');
});

test('unconfigured ollama primary fails over to metered deepseek after HTTP 429', async () => {
  const calls = [];
  const result = await select({
    config: {},
    records: builtInCatalogRecords(),
    env: { DEEPSEEK_API_KEY: 'ds-key', OPENROUTER_API_KEY: 'or-key' },
    random: () => 0.999,
    generate: async ({ record }) => {
      calls.push(record.record_id);
      if (calls.length === 1) throw Object.assign(new Error('rate limited'), { statusCode: 429 });
      return 'fallback-result';
    },
  });
  assert.equal(result, 'fallback-result');
  assert.deepEqual(calls, [
    'direct:ollama/qwen2.5:14b',
    'direct:deepseek/deepseek-flash',
  ]);
});
