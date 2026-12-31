import './isolate.js';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AcpAgent, serveAcp } from '../src/acp.js';
import { readPackageVersion } from '../src/version.js';
import { readSessions, routed, tempDir, toolCall } from './helpers.js';

function setup(t, generate = async ({ prompt: text }) => ({ text: `reply:${text}`, response: { id: 'mock-response' }, usage: { inputTokens: 1, outputTokens: 2 } })) {
  const cwd = tempDir(t);
  const updates = [];
  const runtime = { env: { MINIPLAYER_HOME: cwd }, loadConfig: async () => ({}), loadCatalog: async () => [routed('ollama/test')], generate, random: () => 0 };
  const connect = (options = {}) => new AcpAgent({ runtime, model: 'ollama/test', send: value => updates.push(value.params.update), ...options });
  const messages = id => readSessions(cwd).find(session => session.header.id === id).messages.filter(message => message.role !== 'system');
  const answers = id => messages(id).filter(message => message.role === 'assistant').map(message => message.content[0]?.text);
  return { cwd, updates, runtime, connect, agent: connect(), messages, answers };
}
/** Mock models must work without a config or a catalog. */
const offline = runtime => Object.assign(runtime, {
  loadConfig: async () => { throw new Error('config must not be read'); }, loadCatalog: async () => { throw new Error('catalog must not be read'); },
});
const initialize = agent => agent.handle('initialize', { protocolVersion: 1, clientCapabilities: {} });
const prompt = (sessionId, text) => ({ sessionId, prompt: [{ type: 'text', text }] });

test('ACP stores each session privately, one message per entry', async t => {
  const { cwd, agent, messages } = setup(t);
  assert.deepEqual((await initialize(agent)).agentCapabilities, { loadSession: true, promptCapabilities: {}, sessionCapabilities: { resume: {} } });
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  assert.deepEqual(await agent.handle('session/prompt', prompt(sessionId, 'one')), { stopReason: 'end_turn' });
  const [question, answer] = messages(sessionId);
  assert.deepEqual(question.content, [{ type: 'text', text: 'one' }]);
  assert.deepEqual(answer.content, [{ type: 'text', text: 'reply:one' }]);
  assert.deepEqual([answer.provider, answer.model, answer.responseId, answer.usage.totalTokens], ['ollama', 'test', 'mock-response', 3]);
  const [{ path }] = readSessions(cwd);
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  await agent.handle('session/prompt', prompt(sessionId, 'two'));
  assert.equal(messages(sessionId).length, 4);
});

test('ACP session/load resumes a stored session on a new connection with its history', async t => {
  const seen = [];
  const { cwd, agent, connect, updates, messages } = setup(t, async ({ prompt: text, messages: sent }) => { seen.push(sent); return `reply:${text}`; });
  await initialize(agent);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  await agent.handle('session/prompt', prompt(sessionId, 'remember 7'));

  updates.length = 0;
  const next = connect();
  await initialize(next);
  assert.deepEqual(await next.handle('session/load', { cwd, sessionId, mcpServers: [] }), { sessionId });
  assert.deepEqual(updates.map(update => [update.sessionUpdate, update.content.text]),
    [['user_message_chunk', 'remember 7'], ['agent_message_chunk', 'reply:remember 7']]);
  await next.handle('session/prompt', prompt(sessionId, 'add 5'));
  assert.deepEqual(seen.at(-1), [
    { role: 'user', content: 'remember 7' }, { role: 'assistant', content: 'reply:remember 7' },
    { role: 'user', content: 'add 5' },
  ]);
  assert.equal(messages(sessionId).length, 4);
  updates.length = 0;
  assert.deepEqual(await next.handle('session/resume', { cwd, sessionId, mcpServers: [] }), { sessionId });
  assert.deepEqual(updates, [], 'resume does not replay');
});

test('ACP session/load refuses unknown sessions, another directory and relative cwd', async t => {
  const { cwd, agent } = setup(t);
  await initialize(agent);
  await assert.rejects(agent.handle('session/load', { cwd, sessionId: '00000000-0000-4000-8000-000000000000', mcpServers: [] }), /does not exist/);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  await agent.handle('session/prompt', prompt(sessionId, 'one'));
  await assert.rejects(agent.handle('session/load', { cwd: tempDir(t), sessionId, mcpServers: [] }), /belongs to/);
  await assert.rejects(agent.handle('session/load', { cwd: 'rel', sessionId, mcpServers: [] }), /absolute/);
});

test('invalid config causes session/new to throw error naming file and field', async t => {
  const { cwd, runtime, connect } = setup(t);
  offline(runtime);
  runtime.loadConfig = async () => {
    throw new Error('Config /path/to/bad.json field "tools" must be an array');
  };
  const agent = connect({ model: 'ollama/test' });
  await initialize(agent);
  await assert.rejects(
    agent.handle('session/new', { cwd, mcpServers: [] }),
    /Config \/path\/to\/bad\.json field "tools" must be an array/
  );
});

test('cancel persists the input and an aborted reply', async t => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const { cwd, agent, messages } = setup(t, ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    started();
  }));
  await initialize(agent);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  const pending = agent.handle('session/prompt', prompt(sessionId, 'hang'));
  await ready;
  await agent.handle('session/cancel', { sessionId });
  assert.deepEqual(await pending, { stopReason: 'cancelled' });
  const [question, reply] = messages(sessionId);
  assert.equal(question.content[0].text, 'hang');
  assert.deepEqual([reply.stopReason, reply.content, reply.model], ['aborted', [], 'test']);
});

test('ACP validates handshake, content, and unsupported operations', async t => {
  const { cwd, agent, messages } = setup(t);
  await assert.rejects(agent.handle('session/new', { cwd, mcpServers: [] }), /initialize/);
  await initialize(agent);
  await assert.rejects(initialize(agent), /already initialized/);
  await assert.rejects(agent.handle('session/new', { cwd: '.', mcpServers: [] }), /absolute/);
  await assert.rejects(agent.handle('session/new', { cwd, mcpServers: [{ name: 'tool' }] }), /MCP servers/);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  await assert.rejects(agent.handle('session/prompt', { sessionId, prompt: [{ type: 'image', data: 'bad' }] }), /text and resource_link/);
  await assert.rejects(agent.handle('session/set_mode', { sessionId, modeId: 'yolo' }), /Method not found/);
  await agent.handle('session/prompt', { sessionId, prompt: [{ type: 'resource_link', uri: 'file:///not-read', name: 'reference' }] });
  assert.match(messages(sessionId)[0].content[0].text, /file:\/\/\/not-read/);
});

test('provider error preserves the input with an error reply and no invented output', async t => {
  const { cwd, agent, messages } = setup(t, async () => { throw new Error('original upstream authentication failure'); });
  await initialize(agent);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  await assert.rejects(agent.handle('session/prompt', prompt(sessionId, 'hi')), /original upstream authentication failure/);
  const [question, reply] = messages(sessionId);
  assert.equal(question.content[0].text, 'hi');
  assert.deepEqual([reply.stopReason, reply.errorMessage, reply.content], ['error', 'original upstream authentication failure', []]);
});

test('mock Echo is exact and mock Adder continues from the conversation, across connections too', async t => {
  const { cwd, runtime, connect, answers, messages } = setup(t);
  offline(runtime);
  const echo = connect({ model: 'mock/Echo' });
  await initialize(echo);
  const { sessionId: echoed } = await echo.handle('session/new', { cwd, mcpServers: [] });
  await echo.handle('session/prompt', prompt(echoed, '  hello 🌍\n'));
  await echo.handle('session/prompt', prompt(echoed, 'two\twords'));
  assert.deepEqual(answers(echoed), ['  hello 🌍\n', 'two\twords']);

  const adder = connect({ model: 'mock/Adder' });
  await initialize(adder);
  const { sessionId } = await adder.handle('session/new', { cwd, mcpServers: [] });
  await adder.handle('session/prompt', prompt(sessionId, '2'));
  await adder.handle('session/prompt', prompt(sessionId, '3'));
  const next = connect({ model: undefined });
  await initialize(next);
  await next.handle('session/load', { cwd, sessionId, mcpServers: [] });
  await next.handle('session/prompt', prompt(sessionId, '4'));
  assert.deepEqual(answers(sessionId), ['2', '5', '9']);
  assert.deepEqual([messages(sessionId)[1].provider, messages(sessionId)[1].model, messages(sessionId)[1].usage.totalTokens], ['mock', 'Adder', 0]);
});

test('mock Adder rejects invalid input without changing its accumulator', async t => {
  const { cwd, runtime, connect, messages, answers } = setup(t);
  offline(runtime);
  const mockAgent = connect({ model: 'mock/Adder' });
  await initialize(mockAgent);
  const { sessionId } = await mockAgent.handle('session/new', { cwd, mcpServers: [] });
  await mockAgent.handle('session/prompt', prompt(sessionId, '4'));
  for (const [value, error] of [['nope', /finite decimal number/], ['', /prompt must not be empty/], ['NaN', /finite decimal number/], ['Infinity', /finite decimal number/], ['1x', /finite decimal number/], ['0x10', /finite decimal number/], ['1e3', /finite decimal number/], ['1e309', /finite decimal number/], [`1${'0'.repeat(400)}`, /finite decimal number/]]) {
    await assert.rejects(mockAgent.handle('session/prompt', prompt(sessionId, value)), error);
  }
  await mockAgent.handle('session/prompt', prompt(sessionId, '6'));
  const replies = messages(sessionId).filter(message => message.role === 'assistant');
  assert.equal(answers(sessionId)[0], '4');
  assert.equal(answers(sessionId).at(-1), '10');
  assert.ok(replies.slice(1, -1).every(reply => reply.stopReason === 'error' && reply.content.length === 0));
});

test('mock Adder cancellation does not commit its pending result', async t => {
  const { cwd, runtime, connect, answers } = setup(t);
  offline(runtime);
  const mockAgent = connect({ model: 'mock/Adder' });
  await initialize(mockAgent);
  const { sessionId } = await mockAgent.handle('session/new', { cwd, mcpServers: [] });
  await mockAgent.handle('session/prompt', prompt(sessionId, '1'));
  const pending = mockAgent.handle('session/prompt', prompt(sessionId, '10'));
  await mockAgent.handle('session/cancel', { sessionId });
  assert.deepEqual(await pending, { stopReason: 'cancelled' });
  await mockAgent.handle('session/prompt', prompt(sessionId, '2'));
  assert.equal(answers(sessionId).at(-1), '3');
});

test('mock Adder state is isolated between concurrent sessions', async t => {
  const { cwd, runtime, connect, answers } = setup(t);
  offline(runtime);
  const mockAgent = connect({ model: 'mock/Adder' });
  await initialize(mockAgent);
  const first = await mockAgent.handle('session/new', { cwd, mcpServers: [] });
  const second = await mockAgent.handle('session/new', { cwd, mcpServers: [] });
  await Promise.all([mockAgent.handle('session/prompt', prompt(first.sessionId, '2')), mockAgent.handle('session/prompt', prompt(second.sessionId, '7'))]);
  assert.equal(answers(first.sessionId)[0], '2');
  assert.equal(answers(second.sessionId)[0], '7');
});

test('concurrent prompts on one mock session reject without advancing state twice', async t => {
  const { cwd, runtime, connect, answers } = setup(t);
  offline(runtime);
  const mockAgent = connect({ model: 'mock/Adder' });
  await initialize(mockAgent);
  const { sessionId } = await mockAgent.handle('session/new', { cwd, mcpServers: [] });
  const first = mockAgent.handle('session/prompt', prompt(sessionId, '2'));
  await assert.rejects(mockAgent.handle('session/prompt', prompt(sessionId, '99')), /active prompt/);
  await first;
  assert.equal(answers(sessionId).length, 1);
  assert.equal(answers(sessionId)[0], '2');
});

test('mock Echo preserves ordering across multiple content blocks', async t => {
  const { cwd, runtime, connect, answers } = setup(t);
  offline(runtime);
  const mockAgent = connect({ model: 'mock/Echo' });
  await initialize(mockAgent);
  const { sessionId } = await mockAgent.handle('session/new', { cwd, mcpServers: [] });
  await mockAgent.handle('session/prompt', { sessionId, prompt: [
    { type: 'text', text: 'first' }, { type: 'resource_link', name: 'ref', uri: 'file:///tmp/ref' }, { type: 'text', text: 'last' },
  ] });
  assert.equal(answers(sessionId)[0], 'first\n[Resource: ref] file:///tmp/ref\nlast');
});

test('a fresh ACP agent cannot prompt an old session ID from disk', async t => {
  const { cwd, runtime, connect } = setup(t);
  offline(runtime);
  const first = connect({ model: 'mock/Echo' });
  await initialize(first);
  const { sessionId } = await first.handle('session/new', { cwd, mcpServers: [] });
  await first.handle('session/prompt', prompt(sessionId, 'saved'));
  const fresh = connect({ model: 'mock/Echo' });
  await initialize(fresh);
  await assert.rejects(fresh.handle('session/prompt', prompt(sessionId, 'replayed')), /created or loaded on this connection/);
});

test('mock ACP errors preserve deterministic status data', async t => {
  const { cwd, runtime, connect, messages } = setup(t);
  offline(runtime);
  for (const [model, status, message] of [['RateLimit', 429, 'mock rate limit exceeded'], ['ServerError', 503, 'mock temporary server error']]) {
    const agent = connect({ model: `mock/${model}` });
    await initialize(agent);
    const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
    await assert.rejects(agent.handle('session/prompt', prompt(sessionId, 'test')), error => {
      assert.equal(error.statusCode, status);
      assert.equal(error.data.status, status);
      assert.equal(error.message, message);
      return true;
    });
    assert.equal(messages(sessionId)[1].stopReason, 'error');
  }
});

test('explicit mock ACP selection is fully offline and bypasses config/catalog', async t => {
  const { cwd, runtime, connect, answers } = setup(t);
  offline(runtime);
  const agent = connect({ model: 'mock/Echo' });
  await initialize(agent);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  await agent.handle('session/prompt', prompt(sessionId, 'offline echo'));
  assert.equal(answers(sessionId)[0], 'offline echo');
});

test('unknown mock models fail before config or catalog access', async t => {
  const { cwd, runtime, connect } = setup(t);
  offline(runtime);
  const agent = connect({ model: 'mock/Unknown' });
  await initialize(agent);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  await assert.rejects(agent.handle('session/prompt', prompt(sessionId, 'x')), /Unknown mock model/);
});

test('wire server emits only JSON-RPC, responds to malformed input and stays alive', async t => {
  const { runtime } = setup(t);
  const stdin = new PassThrough(); let output = '';
  const io = { stdin, stdout: { write: chunk => { output += chunk; } }, stderr: { write() {} } };
  const running = serveAcp([], io, runtime);
  stdin.write('{bad json\n');
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: {}, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'unknown' }) + '\n');
  stdin.end();
  assert.equal(await running, 0);
  const responses = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses[1].error.code, -32600);
  assert.equal(responses[1].id, null);
  assert.equal(responses.find(r => r.id === 'init').result.protocolVersion, 1);
  assert.equal(responses.find(r => r.id === 2).error.code, -32601);
});

test('wire request IDs may be reused after the prior request completes', async t => {
  const { runtime } = setup(t);
  const stdin = new PassThrough(); let output = '';
  const io = { stdin, stdout: { write: chunk => { output += chunk; } }, stderr: { write() {} } };
  const running = serveAcp(['-m', 'mock/Echo'], io, runtime);
  const waitFor = async count => {
    for (let attempt = 0; attempt < 100 && output.trim().split('\n').filter(Boolean).length < count; attempt += 1) await new Promise(resolve => setImmediate(resolve));
  };
  const send = message => stdin.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: '2.0', id: 'same', method: 'initialize', params: { protocolVersion: 1 } });
  await waitFor(1);
  // Reuse the ID on a real request after the first request has completed.
  send({ jsonrpc: '2.0', id: 'same', method: 'initialize', params: { protocolVersion: 1 } });
  await waitFor(2);
  stdin.end();
  await running;
  const responses = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(responses.length, 2);
  assert.equal(responses[0].id, 'same');
  assert.equal(responses[1].id, 'same');
  assert.match(responses[1].error.message, /already initialized/);
});

test('ACP initialize returns protocolVersion 1 and the package version', async t => {
  const init = await initialize(setup(t).agent);
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(init.agentInfo, { name: 'miniplayer', version: readPackageVersion() });
});

test('ACP reports text and tool calls as they happen, and an interrupted call as failed on load', async t => {
  let step = 0;
  const { cwd, agent, updates, connect } = setup(t, async () => (step++ ? 'done' : { text: 'Looking.', toolCalls: [toolCall('read', { path: 'missing' })], finishReason: 'tool-calls' }));
  await initialize(agent);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
  await agent.handle('session/prompt', prompt(sessionId, 'go'));
  assert.deepEqual(updates.map(update => [update.sessionUpdate, update.kind ?? update.status ?? update.content.text]),
    [['agent_message_chunk', 'Looking.'], ['tool_call', 'read'], ['tool_call_update', 'failed'], ['agent_message_chunk', '\n\ndone']]);
  agent.loaded.get(sessionId).transcript.appendMessage({ role: 'assistant', content: [{ type: 'toolCall', id: 'x', name: 'bash', arguments: {} }], stopReason: 'toolUse' });
  updates.length = 0;
  const next = connect();
  await initialize(next);
  await next.handle('session/load', { cwd, sessionId, mcpServers: [] });
  assert.deepEqual([updates.at(-1).toolCallId, updates.at(-1).status], ['x', 'failed']);
});

test('ACP permission and tool options apply, and a bad level fails session/new', async t => {
  const seen = [];
  const { cwd, connect } = setup(t, async ({ tools }) => { seen.push(tools.map(tool => tool.name)); return 'ok'; });
  for (const options of [{ permissions: 'read-only' }, { tools: false }]) {
    const agent = connect(options);
    await initialize(agent);
    const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });
    await agent.handle('session/prompt', prompt(sessionId, 'x'));
  }
  assert.deepEqual(seen, [['read'], []]);
  const bad = connect({ permissions: 'all' });
  await initialize(bad);
  await assert.rejects(bad.handle('session/new', { cwd, mcpServers: [] }), /--permissions must be one of/);
});

test('ACP emits usage_update with context size and cumulative session cost, and notices when a request exceeds TPM', async (t) => {
  const cwd = tempDir(t);
  const updates = [];
  let calls = 0;
  const record = routed('openai/priced', {
    context_window: { total_tokens: 1_000_000 },
    pricing: { input_per_1m_tokens: 2, output_per_1m_tokens: 10 },
  });
  const runtime = {
    env: { MINIPLAYER_HOME: cwd, OPENAI_API_KEY: 'fixture' },
    loadConfig: async () => ({ contextFiles: false }),
    loadCatalog: async () => [record],
    generate: async ({ system, messages }) => {
      calls += 1;
      if (system?.startsWith('You are a context summarization')) {
        return { text: '## Goal\ncompacted', usage: { inputTokens: 20_000, outputTokens: 1_000 } };
      }
      if (calls === 1) return { text: 'first', usage: { inputTokens: 50_000, outputTokens: 5_000 } };
      if (calls === 2) {
        assert.equal(messages.length, 3);
        throw Object.assign(
          new Error('Rate limit reached on tokens per min (TPM): Limit 40000, Used 0, Requested 60000. Please try again in 30s.'),
          { statusCode: 429 },
        );
      }
      assert.match(messages[0].content, /compacted/);
      return { text: 'second', usage: { inputTokens: 5_000, outputTokens: 500 } };
    },
  };
  const agent = new AcpAgent({ runtime, model: 'openai/priced', send: (msg) => updates.push(msg.params.update) });
  await initialize(agent);
  const { sessionId } = await agent.handle('session/new', { cwd, mcpServers: [] });

  await agent.handle('session/prompt', prompt(sessionId, 'turn 1'));
  const firstUsage = updates.findLast((u) => u.sessionUpdate === 'usage_update');
  // 50k * $2/1M + 5k * $10/1M = $0.10 + $0.05 = $0.15
  assert.deepEqual(firstUsage, {
    sessionUpdate: 'usage_update',
    used: 55_000,
    size: 1_000_000,
    cost: { amount: 0.15, currency: 'USD' },
  });

  updates.length = 0;
  await agent.handle('session/prompt', prompt(sessionId, 'turn 2'));
  const thought = updates.find((u) => u.sessionUpdate === 'agent_thought_chunk');
  assert.match(thought.content.text, /^\[rate limit: request exceeds 40000 tokens\/min; compacted \d+ -> \d+ tokens\]$/);
  const secondUsage = updates.findLast((u) => u.sessionUpdate === 'usage_update');
  // cumulative cost: $0.15 (turn 1) + ($0.04 + $0.01 = $0.05 summary) + ($0.01 + $0.005 = $0.015 turn 2) = $0.215
  assert.deepEqual(secondUsage, {
    sessionUpdate: 'usage_update',
    used: 5_500,
    size: 1_000_000,
    cost: { amount: 0.215, currency: 'USD' },
  });

  // session/load succeeds even if the catalog cannot be loaded, dropping only usage_update.
  updates.length = 0;
  const offlineRuntime = {
    ...runtime,
    loadCatalog: async () => { throw new Error('offline'); },
  };
  const loader = new AcpAgent({ runtime: offlineRuntime, model: 'openai/priced', send: (msg) => updates.push(msg.params.update) });
  await initialize(loader);
  assert.deepEqual(await loader.handle('session/load', { cwd, sessionId, mcpServers: [] }), { sessionId });
  assert.ok(updates.some((u) => u.sessionUpdate === 'agent_message_chunk'));
  assert.equal(updates.some((u) => u.sessionUpdate === 'usage_update'), false);
});

