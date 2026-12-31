import './isolate.js';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { AcpAgent } from '../src/acp.js';
import { loadConfig } from '../src/config.js';
import { main } from '../src/index.js';
import { readSessions, memoryIo, routed, tempDir } from './helpers.js';

const old = 'openai/gpt-5.6-luna';
const next = 'openai/gpt-6-luna';
const throughProxy = `llmproxy/${old}`;
const tombstone = routed(old, {
  source_model_id: 'gpt-5.6-luna', miniplayer: null,
  blocked: { replacement: next, reason: 'Retired', since: '2026-12-30' },
});

function setup(t) {
  const dir = tempDir(t);
  const config = join(dir, 'config.json');
  writeFileSync(config, '{}');
  const env = { MINIPLAYER_CONFIG: config, MINIPLAYER_HOME: dir, LLMPROXY_URL: 'https://proxy.example', LLMPROXY_KEY: 'fixture-proxy', OPENAI_API_KEY: 'fixture-provider' };
  const calls = [];
  const warnings = [];
  let records = [tombstone, routed(next)];
  const deps = { env, loadConfig, loadCatalog: async () => records, generate: async ({ record }) => { calls.push(record.miniplayer.id); return 'answer'; } };
  return { dir, config, calls, warnings, deps, catalog: value => { records = value; }, configure: value => writeFileSync(config, JSON.stringify(value)),
    async run(...args) {
      const io = memoryIo();
      const code = await main(args, io, deps);
      return { code, ...io.output() };
    },
  };
}

function assertNotice(text, id, replacement, source) {
  assert.ok(text.includes(`Model "${id}" is old; replacement: "${replacement}"`), text);
  assert.ok(text.includes(source), text);
  assert.doesNotMatch(text, /No model matches|Did you mean/);
}

for (const how of ['option', 'config', 'config alias']) {
  test(`a direct blocked model from ${how} fails before a request`, async t => {
    const { run, configure, config, calls } = setup(t);
    let args = [];
    if (how === 'option') args = ['--model', old];
    if (how === 'config') configure({ model: old });
    if (how === 'config alias') { configure({ aliases: { previous: old } }); args = ['-m', 'previous']; }
    const result = await run('run', ...args, 'hello');
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trimEnd().split('\n').length, 1);
    assertNotice(result.stderr, old, next, how === 'option' ? 'the -m/--model option' : `configuration file "${config}"`);
    if (how === 'config alias') assert.match(result.stderr, /alias "previous"/);
    assert.deepEqual(calls, []);
  });
}

test('a configured pool announces a blocked entry before using an already configured alternate', async t => {
  const { run, configure, config, calls } = setup(t);
  configure({ pool: [old, next], poolOrdered: true });
  const result = await run('run', 'hello');
  assert.equal(result.code, 0);
  assert.equal(result.stderr.trimEnd().split('\n').length, 1);
  assertNotice(result.stderr, old, next, config);
  assert.deepEqual(calls, [next]);
});

for (const id of [old, throughProxy]) {
  test(`a resumed ${id} names the session rather than configuration`, async t => {
    const { run, catalog, calls, dir } = setup(t);
    catalog([routed(old), routed(next)]);
    const first = await run('run', '-m', id, '--session', 'new', '--json', 'hello');
    assert.equal(first.code, 0, first.stderr);
    const { sessionId } = JSON.parse(first.stdout);
    catalog([tombstone, routed(next)]);
    const resumed = await run('run', '--session', sessionId, '--json', 'again');
    assert.equal(resumed.code, id === old ? 1 : 0);
    assert.equal(resumed.stderr.trimEnd().split('\n').length, 1);
    assertNotice(resumed.stderr, id, id === old ? next : `llmproxy/${next}`, `session "${sessionId}"`);
    assert.deepEqual(calls, id === old ? [id] : [id, id]);
    const [stored] = readSessions(dir);
    assert.equal(stored.entries.filter(entry => entry.type === 'model_change').length, 1);
  });
}

test('a blocked proxy model reaches the proxy unchanged and warns via ACP and stderr', async t => {
  const { dir, config, configure, calls, warnings, deps } = setup(t);
  configure({ model: throughProxy });
  const updates = [];
  const runtime = { ...deps, warn: text => warnings.push(text) };
  const connect = model => new AcpAgent({ runtime, model, send: value => updates.push(value.params.update) });
  const proxy = connect();
  const newSession = async agent => {
    await agent.handle('initialize', { protocolVersion: 1 });
    return (await agent.handle('session/new', { cwd: dir, mcpServers: [] })).sessionId;
  };
  const id = await newSession(proxy);
  const prompt = sessionId => ({ sessionId, prompt: [{ type: 'text', text: 'hello' }] });
  await proxy.handle('session/prompt', prompt(id));
  await proxy.handle('session/prompt', prompt(id));
  const notices = updates.filter(update => update.sessionUpdate === 'agent_thought_chunk');
  assert.equal(notices.length, 1);
  assertNotice(notices[0].content.text, throughProxy, `llmproxy/${next}`, config);
  assert.deepEqual(warnings, [notices[0].content.text]);
  assert.deepEqual(updates.filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text), ['answer', 'answer']);

  const direct = connect(old);
  const directId = await newSession(direct);
  await assert.rejects(direct.handle('session/prompt', prompt(directId)), error => {
    assertNotice(error.message, old, next, 'the -m/--model option');
    return true;
  });
  assert.equal(warnings.length, 2);
  assertNotice(warnings[1], old, next, 'the -m/--model option');
  assert.deepEqual(calls, [throughProxy, throughProxy]);
});

test('models hides blocked ids in text and JSON, and --all includes them', async t => {
  const { run, catalog } = setup(t);
  for (const format of [[], ['--json']]) {
    const normal = await run('models', ...format);
    const all = await run('models', '--all', ...format);
    assert.equal(normal.code, 0);
    assert.equal(all.code, 0);
    assert.ok(normal.stdout.includes(next));
    assert.ok(!normal.stdout.includes(old));
    assert.ok(all.stdout.includes(old));
  }
  assert.ok(!(await run('models', '--routed', '--all')).stdout.includes(old), 'a tombstone has no route');
  catalog([routed(old, { blocked: tombstone.blocked }), routed(next)]);
  assert.ok(!(await run('models', '--routed')).stdout.includes(old));
  assert.ok((await run('models', '--routed', '--all')).stdout.includes(old));
});
