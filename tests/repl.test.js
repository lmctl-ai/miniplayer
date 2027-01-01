import './isolate.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { bin, marked, readSessions, routed, spawnTestChild, tempDir } from './helpers.js';
import { main } from '../src/index.js';
import { formatToolTrace, formatUsageTrace, formatUsd, WRAP_UP_PROMPT } from '../src/cli.js';

function scriptedIo(lines = [], { isTTY = false } = {}) {
  let stdout = '';
  let stderr = '';
  const text = lines.map(l => `${l}\n`).join('');
  const stream = Readable.from([text]);
  stream.isTTY = isTTY;
  return {
    stdin: stream,
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
    output: () => ({ stdout, stderr }),
  };
}

test('formatToolTrace renders single-line stderr trace without ANSI escapes', () => {
  const line1 = formatToolTrace({
    type: 'tool_call',
    toolName: 'lmgit',
    input: { args: ['status', '--short'] },
  });
  assert.equal(line1, '[tool] lmgit status --short\n');

  const line2 = formatToolTrace({
    type: 'tool_call',
    toolName: 'lmgh',
    input: { args: [] },
  });
  assert.equal(line2, '[tool] lmgh\n');
});

test('formatToolTrace shows the command or path of a built-in tool on one short line', () => {
  assert.equal(formatToolTrace({ toolName: 'bash', input: { command: 'a\n  b' } }), '[tool] bash a b\n');
  assert.equal(formatToolTrace({ toolName: 'read', input: { path: 'x'.repeat(200) } }), `[tool] read ${'x'.repeat(77)}...\n`);
});

function chat(t, cwd = tempDir(t), home = tempDir(t)) {
  const env = { ...process.env, MINIPLAYER_HOME: home };
  const run = (args, lines) => {
    const result = spawnSync(process.execPath, [bin, 'chat', '--no-wrapup', ...args], { cwd, env, input: lines.map((line) => `${line}\n`).join(''), encoding: 'utf8' });
    return { ...result, id: /session: (\S+)/.exec(result.stderr)?.[1] };
  };
  return { cwd, home, env, run };
}
const use = (...calls) => JSON.stringify(calls.map(([name, input]) => ({ name, input })));

test('chat runs tools, prints a trace, and --session continues the same conversation', (t) => {
  const { cwd, home, run } = chat(t);
  const edits = ['a', 'b', 'c'].map((letter) => ({ oldText: letter, newText: letter.toUpperCase() }));
  const first = run(['-m', 'mock/Tools'], [use(['write', { path: 'f', content: 'a b c' }], ['edit', { path: 'f', edits }]), 'bye']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(join(cwd, 'f'), 'utf8'), 'A B C');
  assert.match(first.stderr, /^\[tool\] write f\n\[tool\] edit f\nsession: /);
  assert.match(first.stdout, /Successfully replaced 3 block\(s\) in f\.\nbye\n$/);

  const second = run(['--session', first.id], ['again']);
  assert.deepEqual([second.status, second.stdout, second.id], [0, 'again\n', first.id]);
  const [{ messages }, ...others] = readSessions(home);
  assert.equal(others.length, 0);
  assert.equal(messages.filter((message) => message.role === 'user').length, 3);
  assert.deepEqual(messages.find((message) => message.content[0]?.name === 'write').content[1].arguments, { path: 'f', edits });

  const elsewhere = chat(t, tempDir(t), home).run(['--session', first.id], ['x']);
  assert.equal(elsewhere.status, 1);
  assert.match(elsewhere.stderr, /belongs to/);
  assert.equal(run(['--session', '00000000-0000-4000-8000-000000000000'], ['x']).status, 1);
});

test('chat --permissions and --no-tools limit what a model can do', (t) => {
  const { cwd, run } = chat(t);
  const write = use(['write', { path: 'f', content: 'x' }]);
  const denied = run(['-m', 'mock/Tools', '--permissions', 'read-only'], [write]);
  assert.match(denied.stdout, /^Permission denied: /);
  assert.match(run(['-m', 'mock/Tools', '--no-tools'], [write]).stdout, /Tool write not found/);
  assert.equal(existsSync(join(cwd, 'f')), false);
  assert.match(run(['-m', 'mock/Tools', '--permissions', 'some'], ['x']).stderr, /--permissions must be one of/);
});

test('/compact says when there is nothing to compact, and otherwise shrinks the session', (t) => {
  const { stderr } = chat(t).run(['-m', 'mock/Echo'], ['/compact', 'one', 'two', '/compact']);
  assert.match(stderr, /^nothing to compact\n\[compacted: \d+ -> \d+ tokens\]\n/);
});

test('the chat CLI runs bash commands with the expected session directory', (t) => {
  const { cwd, run } = chat(t);
  const result = run(['-m', 'mock/Tools'], [use(['bash', { command: 'printf OK > shell-result; cat shell-result' }])]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^OK/);
  assert.equal(readFileSync(join(cwd, 'shell-result'), 'utf8'), 'OK');
});

test('SIGTERM and SIGINT stop a running tool, record the turn, and print the session id on stderr', { skip: process.platform === 'win32' && 'Windows terminates the process without delivering a catchable signal', timeout: 15000 }, async (t) => {
  for (const [signal, expectedCode] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    const { cwd, home, env } = chat(t);
    const { child } = spawnTestChild(t, [bin, 'chat', '-m', 'mock/Tools'], { cwd, env });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.stdin.write(`${use(['bash', { command: '(sleep 1; touch survived) & echo up > started; sleep 30' }])}\n`);
    while (!existsSync(join(cwd, 'started'))) await new Promise((resolve) => setTimeout(resolve, 20));
    child.kill(signal);
    const [code] = await once(child, 'exit');
    assert.equal(code, expectedCode, `${signal}: ${stderr}`);
    const [stored] = readSessions(home);
    assert.match(stored.messages.at(-1).content[0].text, /Command aborted$/);
    assert.match(stderr, new RegExp(`^session: ${stored.header.id}$`, 'm'), `${signal}: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(existsSync(join(cwd, 'survived')), false);
  }
});

test('non-TTY chat exits 1 when the last turn fails (including 402 and 429) and 0 when recovered or interactive', async (t) => {
  const record = routed('openai/test');
  const runChat = (lines, { isTTY = false, generate }) => {
    const io = scriptedIo(lines, { isTTY });
    return main(['chat', '-m', 'openai/test', '--no-wrapup'], io, {
      env: { MINIPLAYER_HOME: tempDir(t), OPENAI_API_KEY: 'fixture' },
      loadConfig: async () => ({ contextFiles: false }),
      loadCatalog: async () => [record],
      generate,
    }).then((code) => ({ code, ...io.output() }));
  };

  for (const [label, statusCode, message] of [
    ['402', 402, 'budget exhausted'],
    ['429', 429, 'rate limit exceeded'],
    ['error', undefined, 'upstream broke'],
  ]) {
    const res = await runChat(['first', '/help', '/exit'], {
      generate: async () => { throw Object.assign(new Error(message), statusCode ? { statusCode } : {}); },
    });
    assert.equal(res.code, 1, label);
    assert.match(res.stderr, new RegExp(`error: ${message}`));
    assert.match(res.stderr, /^session: [0-9a-f-]+$/m, label);
  }

  let calls = 0;
  const recovered = await runChat(['first', 'second'], {
    generate: async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient');
      return 'ok';
    },
  });
  assert.equal(recovered.code, 0);
  assert.equal(recovered.stdout, 'ok\n');

  const interactive = await runChat(['first', '/exit'], {
    isTTY: true,
    generate: async () => { throw Object.assign(new Error('budget exhausted'), { statusCode: 402 }); },
  });
  assert.equal(interactive.code, 0);
});

test('REPL chat loop processes user messages, /help, and /exit with wrap-up', async () => {
  const io = scriptedIo(['hello world', '/help', '/exit'], { isTTY: true });
  const exitCode = await main(['chat', '-m', 'mock/Echo', '--wrapup'], io);

  assert.equal(exitCode, 0);
  const { stdout } = io.output();
  assert.ok(stdout.includes('hello world'));
  assert.ok(stdout.includes('/exit'));
  assert.ok(stdout.includes('/compact'));
  assert.ok(stdout.includes('/help'));
  assert.ok(stdout.includes('nothing to update'));
});

test('REPL --no-wrapup disables wrap-up on exit', async () => {
  const io = scriptedIo(['test message', '/exit'], { isTTY: true });
  const exitCode = await main(['chat', '-m', 'mock/Echo', '--no-wrapup'], io);

  assert.equal(exitCode, 0);
  assert.ok(!io.output().stdout.includes('nothing to update'));
});

test('REPL config wrapUp: false disables wrap-up on exit', async () => {
  const io = scriptedIo(['test message', '/exit'], { isTTY: true });
  const prompts = [];
  const exitCode = await main(['chat', '-m', 'ollama/test'], io, {
    loadConfig: async () => ({ wrapUp: false, durableMemory: true }), loadCatalog: async () => [routed('ollama/test')],
    generate: async ({ prompt }) => { prompts.push(prompt); return 'ok'; },
  });

  assert.equal(exitCode, 0);
  assert.deepEqual(prompts, ['test message']);
});

test('REPL wrap-up failure prints 1 line to stderr and never blocks exit', async () => {
  const io = scriptedIo(['test message', '/exit'], { isTTY: true });
  const exitCode = await main(['chat', '-m', 'ollama/test', '--wrapup'], io, {
    loadCatalog: async () => [routed('ollama/test')],
    loadConfig: async () => ({}),
    generate: async ({ prompt }) => {
      if (prompt === WRAP_UP_PROMPT) {
        throw new Error('simulated network timeout in wrapup');
      }
      return `reply:${prompt}`;
    },
  });

  assert.equal(exitCode, 0);
  const { stderr } = io.output();
  assert.ok(stderr.includes('wrap-up error: simulated network timeout in wrapup'));
});

test('run command does not wrap up by default but wraps up when --wrapup flag is passed', async () => {
  // Default: no wrap-up
  const io1 = scriptedIo([]);
  await main(['run', '-m', 'mock/Echo', 'run prompt'], io1);
  assert.equal(io1.output().stdout.includes('nothing to update'), false);

  // With --wrapup
  const io2 = scriptedIo([]);
  await main(['run', '-m', 'mock/Echo', '--wrapup', 'run prompt'], io2);
  assert.ok(io2.output().stdout.includes('nothing to update'));
});

test('non-TTY stdin with no args behaves as run reading stdin', async () => {
  const io = scriptedIo(['piped stdin input'], { isTTY: false });
  const exitCode = await main([], io, {
    generate: async ({ prompt }) => `processed:${prompt}`,
    env: { OPENAI_API_KEY: 'fixture-key' },
    loadCatalog: async () => [marked(routed('openai/test'))],
    loadConfig: async () => ({}),
  });

  assert.equal(exitCode, 0);
  assert.ok(io.output().stdout.includes('processed:piped stdin input'));
});

test('chat prints context size and cumulative session cost on stderr after each turn', async (t) => {
  assert.equal(formatUsd(0), '$0.00');
  assert.equal(formatUsd(0.0042), '$0.0042');
  assert.equal(formatUsd(0.15), '$0.15');
  assert.equal(formatUsd(18.4), '$18.40');
  assert.equal(formatUsageTrace({ used: 1200, size: 200000, cost: 0.045 }), '[context: 1200/200000 tokens, cost: $0.045]\n');
  assert.equal(formatUsageTrace({ used: 1200, size: 32768 }), '[context: 1200/32768 tokens]\n');

  const io = scriptedIo(['first', 'second', '/exit'], { isTTY: false });
  let step = 0;
  const record = routed('openai/priced', {
    context_window: { total_tokens: 200_000 },
    pricing: { input_per_1m_tokens: 2, output_per_1m_tokens: 10 },
  });
  const code = await main(['chat', '-m', 'openai/priced', '--no-wrapup'], io, {
    env: { MINIPLAYER_HOME: tempDir(t), OPENAI_API_KEY: 'fixture' },
    loadConfig: async () => ({ contextFiles: false }),
    loadCatalog: async () => [record],
    generate: async () => {
      step += 1;
      return { text: `answer ${step}`, usage: { inputTokens: step * 10_000, outputTokens: 1_000 } };
    },
  });
  assert.equal(code, 0, io.output().stderr);
  assert.deepEqual(
    io.output().stderr.trimEnd().split('\n').slice(0, 2),
    [
      '[context: 11000/200000 tokens, cost: $0.03]',
      '[context: 21000/200000 tokens, cost: $0.08]',
    ],
  );
  assert.match(io.output().stderr, /^session: [0-9a-f-]+$/m);
});
