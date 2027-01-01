import './isolate.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { Agent } from '../src/agent-loop.js';
import { Transcript, sessionsDirectory } from '../src/transcript.js';
import { faketool, marked, readSessions, routed, tempDir, toolCall } from './helpers.js';

/** An agent on ollama/test whose model answers with `replies`, one per step (a value, or a function of the request). */
function setup(t, replies, { config = {}, records = [routed('ollama/test')], env = {}, ...options } = {}) {
  const cwd = tempDir(t);
  const home = tempDir(t);
  const requests = [];
  const warnings = [];
  const events = [];
  const runtime = {
    env: { MINIPLAYER_HOME: home, PATH: process.env.PATH, ...env }, random: () => 0.999, warn: (message) => warnings.push(message),
    generate: async (request) => {
      requests.push(request);
      const reply = replies[requests.length - 1];
      return typeof reply === 'function' ? reply(request) : reply;
    },
  };
  const directory = sessionsDirectory(runtime.env);
  const make = (transcript, extra) => new Agent({ runtime, config, loadRecords: async () => records, transcript, selector: 'ollama/test', system: 'S', ...options, ...extra });
  const agent = make(Transcript.create({ directory, cwd }));
  return {
    cwd, home, requests, warnings, events, agent, runtime,
    turn: (text, extra) => agent.turn(text, { onEvent: (event) => events.push(event), ...extra }),
    resume: (extra) => make(Transcript.open({ directory, id: agent.transcript.id, cwd }), extra),
    session: () => readSessions(home)[0],
  };
}
const calls = (...list) => ({ toolCalls: list.map(([name, input], i) => toolCall(name, input, `c${i}`)), finishReason: 'tool-calls' });
const results = (session) => session.messages.filter((message) => message.role === 'toolResult');
const roles = (session) => session.messages.map((message) => message.role);

test('a turn writes a file, edits it in three places, and stores the calls intact', async (t) => {
  const edits = [{ oldText: 'one', newText: '1' }, { oldText: 'two', newText: '2' }, { oldText: 'three', newText: '3' }];
  const { cwd, turn, requests, events, session } = setup(t, [
    { ...calls(['write', { path: 'f', content: 'one\ntwo\nthree\n' }]), text: 'Writing.' }, calls(['edit', { path: 'f', edits }]), 'All done.',
  ]);
  assert.equal(await turn('go'), 'All done.');
  assert.equal(readFileSync(join(cwd, 'f'), 'utf8'), '1\n2\n3\n');
  assert.deepEqual(roles(session()), ['system', 'user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant']);
  const [system, , , , second] = session().messages;
  assert.equal(system.sections.preamble, 'S');
  assert.deepEqual(system.toolsAdded.map((tool) => tool.name), ['read', 'bash', 'edit', 'write']);
  assert.deepEqual(second.content[0].arguments, { path: 'f', edits });
  assert.equal(second.stopReason, 'toolUse');
  assert.deepEqual(requests[2].messages.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant', 'tool']);
  assert.deepEqual(events.map((event) => event.type), ['text', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'text']);
  assert.equal(requests[0].system, 'S');
});

test('bad calls become error results and the turn goes on', async (t) => {
  const { turn, session } = setup(t, [
    calls(['nope', {}], ['read', {}], ['read', { path: 'missing' }], ['bash', { command: 'exit 4' }]), 'ok',
  ]);
  assert.equal(await turn('go'), 'ok');
  const [unknown, invalid, missing, failed] = results(session());
  assert.ok([unknown, invalid, missing, failed].every((result) => result.isError));
  assert.equal(unknown.content[0].text, 'Tool nope not found');
  assert.match(invalid.content[0].text, /Validation failed for tool "read"/);
  assert.match(missing.content[0].text, /ENOENT/);
  assert.match(failed.content[0].text, /exited with code 4/);
});

test('a denied call is an error for the model, never a question', async (t) => {
  const { cwd, turn, session, requests } = setup(t, [
    calls(['bash', { command: 'touch no' }], ['write', { path: '../out', content: 'x' }], ['write', { path: 'in', content: 'x' }]), 'ok',
  ], { permissions: 'workspace' });
  assert.equal(await turn('go'), 'ok');
  assert.deepEqual(requests[0].tools.map((tool) => tool.name), ['read', 'edit', 'write']);
  const [bash, outside, inside] = results(session());
  assert.match(bash.content[0].text, /^Permission denied: /);
  assert.match(outside.content[0].text, /^Permission denied: .*outside/);
  assert.equal(inside.isError, false);
  assert.equal(readFileSync(join(cwd, 'in'), 'utf8'), 'x');
});

test('calls cut off by the output limit are not run', async (t) => {
  const { turn, session } = setup(t, [{ ...calls(['bash', { command: 'touch no' }]), finishReason: 'length' }, 'ok']);
  await turn('go');
  assert.match(results(session())[0].content[0].text, /^Tool call "bash" was not executed: the response hit the output token limit/);
});

test('the step limit ends the turn with an error', async (t) => {
  const step = calls(['bash', { command: 'true' }]);
  const { turn, requests } = setup(t, [step, step, step], { config: { maxSteps: 2 } });
  await assert.rejects(turn('go'), /Tool-call step limit \(2\)/);
  assert.equal(requests.length, 2);
});

test('call ids repeated by the provider are made unique', async (t) => {
  const step = calls(['bash', { command: 'true' }]);
  const { turn, session, requests } = setup(t, [step, step, 'ok']);
  await turn('go');
  assert.deepEqual(results(session()).map((result) => result.toolCallId), ['c0', 'c0_2']);
  assert.deepEqual(requests[2].messages.filter((message) => message.role === 'tool').map((message) => message.content[0].toolCallId), ['c0', 'c0_2']);
});

test('cancelling stops the tool, answers every pending call, and the session goes on', { timeout: 15000 }, async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const { agent, turn, cwd, session, resume, requests } = setup(t, [
    calls(['bash', { command: 'echo hi; touch started; sleep 30' }], ['bash', { command: 'true' }]), 'later',
  ]);
  const stopped = assert.rejects(agent.turn('go', { signal: controller.signal }));
  while (!existsSync(join(cwd, 'started'))) await delay(20, undefined, { signal: t.signal });
  controller.abort();
  await stopped;
  assert.deepEqual(results(session()).map((result) => result.content[0].text), ['hi\n\nCommand aborted', 'Operation aborted']);
  assert.equal(await resume().turn('again'), 'later');
  assert.equal(requests[1].messages.at(-1).content, 'again');
  assert.ok(turn);
});

test('a broken turn after tool steps keeps completed work and partial output of an aborted external tool, and resumes cleanly', { timeout: 15000 }, async (t) => {
  const { cwd, turn, session, resume, requests } = setup(t, [
    calls(['write', { path: 'done.txt', content: 'saved\n' }]),
    () => { throw Object.assign(new Error('No response received from provider within 300s'), { code: 'UND_ERR_HEADERS_TIMEOUT' }); },
    'continued',
  ]);
  await assert.rejects(turn('first'), /No response received/);
  assert.equal(readFileSync(join(cwd, 'done.txt'), 'utf8'), 'saved\n');
  assert.equal(session().messages.at(-1).stopReason, 'error');
  assert.equal(await resume().turn('keep going'), 'continued');
  assert.ok(requests[2].messages.some((m) => m.role === 'tool' && m.content[0].toolName === 'write'));
  assert.equal(requests[2].messages.at(-1).content, 'keep going');

  const controller = new AbortController();
  t.after(() => controller.abort());
  const marker = join(tempDir(t), 'ext-ready');
  const ext = setup(t, [
    calls(['ext', { args: ['sleep', '10000', 'before-cancel', marker] }]),
    'after-ext-cancel',
  ], { config: { tools: [{ name: 'ext', command: faketool }] } });
  const running = assert.rejects(ext.agent.turn('run ext', { signal: controller.signal }));
  while (!existsSync(marker)) await delay(20, undefined, { signal: t.signal });
  await delay(50);
  controller.abort();
  await running;
  assert.match(results(ext.session())[0].content[0].text, /before-cancel[\s\S]*The tool operation was aborted/);
  assert.equal(await ext.resume().turn('next'), 'after-ext-cancel');
  assert.match(JSON.stringify(ext.requests[1].messages), /before-cancel/);
});

test('a session killed during a tool call can be resumed', async (t) => {
  const { agent, resume, requests, turn } = setup(t, ['first', 'second']);
  await turn('one');
  agent.transcript.appendMessage({ role: 'user', content: 'two' });
  agent.transcript.appendMessage({ role: 'assistant', provider: 'ollama', model: 'test', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'x', name: 'bash', arguments: { command: 'true' } }] });
  await resume().turn('three');
  const [call, result, user] = requests[1].messages.slice(-3);
  assert.equal(call.content[0].toolCallId, 'x');
  assert.deepEqual(result.content[0].output, { type: 'error-text', value: 'No result provided' });
  assert.equal(user.content, 'three');
});

test('known keys never reach the transcript, the model or an error', async (t) => {
  const env = { DEEPSEEK_API_KEY: 'sk-deepseek-secret', LLMPROXY_KEY: 'proxy-secret-key' };
  const { agent, turn, home, requests, session, events } = setup(t, [
    calls(['bash', { command: 'echo $DEEPSEEK_API_KEY $LLMPROXY_KEY; printf config-%s secret; exit 1' }]), 'ok',
    () => { throw new Error('401 for key sk-deepseek-secret'); },
  ], { env, records: [routed('ollama/test'), routed('deepseek/x')], config: { provider: { openai: { apiKey: 'config-secret' } } } });
  await turn('go');
  await assert.rejects(turn('again'), (error) => error.message === '401 for key [redacted]');
  assert.match(results(session())[0].content[0].text, /^\[redacted\] \[redacted\]\n\[redacted\]\n/);
  const everything = readFileSync(session().path, 'utf8') + JSON.stringify([requests[1].messages.at(-1), events.at(-2)]);
  assert.doesNotMatch(everything, /deepseek-secret|proxy-secret|config-secret/);
  assert.equal(session().messages.at(-1).errorMessage, '401 for key [redacted]');
  assert.ok(home && agent);
});

const busy = () => { throw Object.assign(new Error('rate limited'), { statusCode: 429 }); };
const pool = {
  selector: undefined, env: { OPENAI_API_KEY: 'fixture', ANTHROPIC_API_KEY: 'fixture' },
  records: ['openai/a', 'anthropic/b'].map((id, index) => marked(routed(id, {
    pricing: { input_per_1m_tokens: index + 1, output_per_1m_tokens: 1 }, capabilities: { supports_function_calling: true },
  }))),
};

test('another pool model takes over only before the first step has succeeded', async (t) => {
  const first = setup(t, [busy, 'from b', 'b again', busy], pool);
  assert.equal(await first.turn('go'), 'from b');
  const { entries } = first.session();
  assert.deepEqual(entries.filter((entry) => entry.type === 'model_change').map((entry) => entry.modelId), ['b']);
  await first.turn('more');
  assert.equal(first.requests[2].record.vendor_model_id, 'b', 'the session stays with the model that answered');
  await assert.rejects(first.turn('resume'), /rate limited/);
  assert.equal(first.requests.length, 4, 'a saved model does not fall back to the default pool');

  const later = setup(t, [calls(['bash', { command: 'true' }]), busy], pool);
  await assert.rejects(later.turn('go'), /rate limited/);
  assert.equal(later.requests.length, 2);
  assert.equal(later.session().messages.at(-1).stopReason, 'error');
});

test('without a usable model nothing is written', async (t) => {
  const { turn, home } = setup(t, [], { selector: undefined, records: [] });
  await assert.rejects(turn('go'), /Specify -m\/--model/);
  assert.deepEqual(readSessions(home), []);
});

test('a model without tool support runs without tools, with one warning; --no-tools without one', async (t) => {
  const records = [routed('ollama/test', { capabilities: { supports_function_calling: false } })];
  const one = setup(t, ['a', 'b'], { records });
  await one.turn('x');
  await one.turn('y');
  assert.deepEqual(one.requests.map((request) => request.tools), [[], []]);
  assert.deepEqual(one.warnings, ['Model ollama/test does not support tool calling; running without tools.']);
  const two = setup(t, ['a'], { records, tools: false });
  await two.turn('x');
  assert.deepEqual([two.requests[0].tools, two.warnings], [[], []]);
});

test('changes to the prompt and the tools are recorded as patches', async (t) => {
  const { turn, resume, session, requests } = setup(t, ['a', 'b', 'c']);
  await turn('x');
  await resume().turn('y');
  await resume({ system: 'T', permissions: 'read-only' }).turn('z');
  const systems = session().messages.filter((message) => message.role === 'system');
  assert.equal(systems.length, 2, 'an unchanged prompt is not repeated');
  assert.equal(systems[1].sections.preamble, 'T');
  assert.deepEqual(systems[1].toolsRemoved, [{ name: 'bash' }, { name: 'edit' }, { name: 'write' }]);
  assert.equal(requests[2].system, 'T');
});

test('bash commands can see the session and the model, and external tools run in the session directory', async (t) => {
  const { cwd, agent, turn, session } = setup(t, [
    calls(['bash', { command: 'echo $MINIPLAYER_SESSION_ID $MINIPLAYER_MODEL' }], ['where', { args: ['cwd'] }]), 'ok',
  ], { config: { tools: [{ name: 'where', command: faketool }] } });
  await turn('go');
  const [env, where] = results(session());
  assert.equal(env.content[0].text, `${agent.transcript.id} ollama/test`);
  assert.equal(realpathSync.native(JSON.parse(where.content[0].text).stdout.trimEnd()), realpathSync.native(cwd));
});

test('a mistake in the permissions stops the session before the first request', async (t) => {
  const { turn, requests } = setup(t, ['x'], { permissions: 'all' });
  await assert.rejects(turn('go'), /--permissions must be one of/);
  assert.equal(requests.length, 0);
});

test('a long session is summarised, and the summary is updated the next time', async (t) => {
  const summaries = [];
  const reply = (request) => {
    if (!request.system.startsWith('You are a context summarization')) return `answer ${'x'.repeat(400)}`;
    summaries.push(request);
    return `## Goal\nsummary ${summaries.length}`;
  };
  const { cwd, turn, requests, session, resume } = setup(t, Array(20).fill(reply), { config: { compact: { thresholdTokens: 500 } }, tools: false });
  for (let i = 1; i <= 8; i += 1) await turn(`question ${i} ${'y'.repeat(200)}`);
  assert.ok(summaries.length >= 2);
  assert.ok(summaries.every((request) => request.tools.length === 0));
  assert.match(summaries[0].prompt, /^<conversation>\n\[User\]: question 1 /);
  assert.match(summaries[1].prompt, /<previous-summary>\n## Goal\nsummary 1\n<\/previous-summary>/);
  assert.doesNotMatch(summaries[1].prompt, /question 1 /);
  const last = requests.at(-1).messages;
  assert.match(last[0].content, new RegExp(`^The conversation history before this point was compacted.*summary ${summaries.length}`, 's'));
  assert.match(last.at(-1).content, /question 8/);
  const compaction = session().entries.find((entry) => entry.type === 'compaction');
  assert.equal(compaction.systemMessage.sections.preamble, 'S');
  assert.ok(compaction.tokensBefore > 500 && compaction.usage && compaction.firstKeptEntryId);
  await resume().turn('after');
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /question 1 /);
  assert.ok(cwd);
});

test('a failed summary is a warning, tried once per turn, and the turn goes on', async (t) => {
  let attempts = 0;
  const reply = (request) => {
    if (!request.system.startsWith('You are a context')) return attempts && request.messages.length < 5 ? calls(['bash', { command: 'true' }]) : 'fine';
    attempts += 1;
    throw new Error('no summary today');
  };
  const { turn, warnings } = setup(t, Array(9).fill(reply), { config: { compact: { thresholdTokens: 1 } } });
  await turn('one');
  assert.equal(await turn('two'), 'fine');
  assert.equal(attempts, 1);
  assert.match(warnings[0], /Compaction failed: no summary today; continuing with the full context/);
});

test('compactNow keeps the last turn, and says when there is nothing to do', async (t) => {
  const { agent, turn, requests } = setup(t, ['a', 'b', 'the summary', 'c']);
  assert.equal(await agent.compactNow(), false);
  await turn('one');
  assert.equal(await agent.compactNow(), false);
  await turn('two');
  assert.equal(await agent.compactNow(), true);
  await turn('three');
  assert.deepEqual(requests.at(-1).messages.map((message) => message.role), ['user', 'assistant', 'user']);
  assert.match(requests.at(-1).messages[0].content, /the summary.*two$/s);
});

test('a session file holds no request settings', async (t) => {
  const { cwd, turn, session } = setup(t, ['a']);
  writeFileSync(join(cwd, 'x'), '');
  await turn('one');
  assert.doesNotMatch(readFileSync(session().path, 'utf8'), /apiKey|api_key/i);
});

test('a model that was offered no tools cannot run one', async (t) => {
  const { cwd, turn, session, requests } = setup(t, [calls(['write', { path: 'f', content: 'x' }]), 'ok'],
    { records: [routed('ollama/test', { capabilities: { supports_function_calling: false } })] });
  assert.equal(await turn('go'), 'ok');
  assert.deepEqual(requests[0].tools, []);
  assert.match(results(session())[0].content[0].text, /was not offered to this model/);
  assert.throws(() => readFileSync(join(cwd, 'f')), /ENOENT/);
});

test('1M-window models auto-compact above 200k by default and below higher-priced prompt tiers', async (t) => {
  const summaries = [];
  const reply = (tokens) => (request) => {
    if (request.system?.startsWith('You are a context summarization')) {
      summaries.push(request);
      return { text: '## Goal\nsummary', usage: { inputTokens: 1_000, outputTokens: 200 } };
    }
    return { text: 'ok', usage: { inputTokens: tokens, outputTokens: 100 } };
  };

  const million = routed('openai/million', { context_window: { total_tokens: 1_000_000 } });
  const plain = setup(t, [reply(205_000), reply(5_000), reply(5_000)], {
    selector: 'openai/million', records: [million], env: { OPENAI_API_KEY: 'fixture' }, tools: false,
  });
  await plain.turn('first');
  assert.equal(summaries.length, 0);
  await plain.turn('second');
  assert.equal(summaries.length, 1, 'compacts once context exceeds 200k on a 1M window');

  summaries.length = 0;
  const tiered = routed('anthropic/tiered', {
    context_window: { total_tokens: 1_000_000 },
    pricing_tiers: [
      { prompt_tokens: { min: 0, max: 100_000 }, input: 0.1, output: 0.5 },
      { prompt_tokens: { min_exclusive: 100_000, max: null }, input: 0.5, output: 2.5 },
    ],
  });
  const tieredRun = setup(t, [reply(90_000), reply(5_000), reply(5_000)], {
    selector: 'anthropic/tiered', records: [tiered], env: { ANTHROPIC_API_KEY: 'fixture' }, tools: false,
  });
  await tieredRun.turn('first');
  assert.equal(summaries.length, 0);
  await tieredRun.turn('second');
  assert.equal(summaries.length, 1, 'compacts below the 100k price tier');
});

test('a single request exceeding a 429 TPM limit fails cleanly without looping when there is no prior history or when the newest tool result alone exceeds the limit', async (t) => {
  const notices = [];
  const { turn, requests } = setup(t, [
    () => {
      throw Object.assign(
        new Error('Request too large on tokens per min (TPM): Limit 10000, Requested 25000.'),
        { statusCode: 429 },
      );
    },
  ], { onModelNotice: (msg) => notices.push(msg) });
  await assert.rejects(turn('huge initial prompt'), /Request too large/);
  assert.equal(requests.length, 1);
  assert.deepEqual(notices, ['[rate limit: request exceeds 10000 tokens/min; nothing earlier to compact]']);

  const toolNotices = [];
  const big = setup(t, [
    'earlyok',
    calls(['write', { path: 'big', content: 'z'.repeat(10_000) }], ['read', { path: 'big' }]),
    () => {
      throw Object.assign(
        new Error('Rate limit reached on tokens per min (TPM): Limit 1000, Used 0, Requested 2600.'),
        { statusCode: 429 },
      );
    },
  ], { onModelNotice: (msg) => toolNotices.push(msg) });
  await big.turn('first');
  await assert.rejects(big.turn('run big tool'), /Limit 1000/);
  assert.equal(big.requests.length, 3, 'skips a useless summary call when the newest tool result alone exceeds the limit');
  assert.deepEqual(toolNotices, ['[rate limit: request exceeds 1000 tokens/min; newest context alone exceeds limit]']);
});
