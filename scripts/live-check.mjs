#!/usr/bin/env node
// Live check: a few tiny prompts per provider whose key env var is set, through the miniplayer CLI.
// Spends a few cents at most. Never prints key values. Not part of `npm test`.
// Usage: node scripts/live-check.mjs [--list] [--keep] [member ...]   (--keep leaves the session files behind)
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/miniplayer.js', import.meta.url));
const TIMEOUT_MS = 90_000;
const MEMBERS = {
  ollama: { model: 'ollama/qwen2.5:14b' },
  'ollama-cloud': { model: 'ollama-cloud/deepseek-v4.1-flash', key: 'OLLAMA_API_KEY' },
  openai: { model: 'openai/gpt-6-luna', key: 'OPENAI_API_KEY' },
  anthropic: { model: 'anthropic/claude-haiku-5-5', key: 'ANTHROPIC_API_KEY' },
  deepseek: { model: 'deepseek/deepseek-v4-flash', key: 'DEEPSEEK_API_KEY' },
  openrouter: { model: 'openrouter/deepseek/deepseek-v4-flash', key: 'OPENROUTER_API_KEY' },
  // Through an llmproxy server, with one app key. Set LLMPROXY_URL as well.
  'llmproxy-openai': { model: 'llmproxy/openai/gpt-6-luna', key: 'LLMPROXY_KEY', needs: 'LLMPROXY_URL' },
  'llmproxy-anthropic': { model: 'llmproxy/anthropic/claude-haiku-5-5', key: 'LLMPROXY_KEY', needs: 'LLMPROXY_URL' },
  'llmproxy-ollama-cloud': { model: 'llmproxy/ollama-cloud/deepseek-v4.1-flash', key: 'LLMPROXY_KEY', needs: 'LLMPROXY_URL' },
  'llmproxy-deepseek': { model: 'llmproxy/deepseek/deepseek-flash', key: 'LLMPROXY_KEY', needs: 'LLMPROXY_URL' },
  'llmproxy-openrouter': { model: 'llmproxy/openrouter/z-ai/glm-5.4', key: 'LLMPROXY_KEY', needs: 'LLMPROXY_URL' },
  'llmproxy-gemini': { model: 'llmproxy/gemini/gemini-3.8-flash', key: 'LLMPROXY_KEY', needs: 'LLMPROXY_URL' },
};

const argv = process.argv.slice(2).filter((arg) => arg !== '--keep');
const keep = process.argv.includes('--keep');
if (argv.includes('--list')) {
  for (const [name, m] of Object.entries(MEMBERS)) console.log(`${name}\t${m.model}\t${m.key ?? 'keyless'}`);
  process.exit(0);
}
const unknown = argv.filter((name) => !Object.hasOwn(MEMBERS, name));
if (unknown.length > 0) {
  console.error(`unknown member: ${unknown.join(', ')} (known: ${Object.keys(MEMBERS).join(', ')})`);
  process.exit(2);
}

const secrets = Object.values(MEMBERS).map((m) => m.key && process.env[m.key]).filter(Boolean);
const redact = (text) => secrets.reduce((out, secret) => out.replaceAll(secret, '[redacted]'), text);

const root = mkdtempSync(join(tmpdir(), 'miniplayer-live-'));
process.on('exit', () => (keep ? console.log(`kept ${root}`) : rmSync(root, { recursive: true, force: true })));
// An empty config: a key or alias in the user's own config must not decide the result.
const config = join(root, 'config.json');
writeFileSync(config, '{}');

// Members run concurrently, so each gets its own directories and session store.
function sandbox(name) {
  const [work, elsewhere, home] = ['work', 'elsewhere', 'home'].map((dir) => join(root, name, dir));
  for (const dir of [work, elsewhere, home]) mkdirSync(dir, { recursive: true });
  const cli = (args, { cwd = work, input = '', env = {} } = {}) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd, timeout: TIMEOUT_MS,
      env: { ...process.env, MINIPLAYER_CONFIG: config, MINIPLAYER_HOME: home, ...env },
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { err += chunk; });
    child.stdin.on('error', () => {}); // the CLI may exit before it reads stdin
    child.stdin.end(input);
    child.on('error', (error) => resolve({ code: null, out: '', err: '', error }));
    child.on('close', (code, signal) => resolve({ code: code ?? signal, out: out.trim(), err: err.trim() }));
  });
  return { cli, work, elsewhere, home };
}

const lines = (text) => text.trim().split('\n');
/** The messages of one stored session. Throws when a key got into any session file. */
function storedMessages(home, id) {
  const files = readdirSync(join(home, 'sessions'), { recursive: true }).filter((name) => name.endsWith('.jsonl'));
  const texts = new Map(files.map((name) => [name, readFileSync(join(home, 'sessions', name), 'utf8')]));
  if ([...texts.values()].some((text) => secrets.some((secret) => text.includes(secret)))) throw new Error('a session file contains an API key');
  const [, text] = [...texts].find(([name]) => name.includes(id)) ?? [];
  return text ? lines(text).map((line) => JSON.parse(line).message).filter(Boolean) : [];
}
const results = (messages, name) => messages.filter((message) => message.role === 'toolResult' && message.toolName === name);

function check(ok, result, expected) {
  if (ok) return;
  const got = redact(result.error?.message || result.err || result.out || '(no output)').replace(/\s+/g, ' ').slice(0, 160);
  throw new Error(`expected ${expected}; exit ${result.code}: ${got}`);
}

const CASES = {
  async pong({ model }, { cli }) {
    const r = await cli(['run', '-m', model, 'Reply with exactly: pong']);
    check(r.code === 0 && r.out === 'pong', r, 'exactly "pong"');
  },
  async stdin({ model }, { cli }) {
    const r = await cli(['run', '-m', model], { input: 'Reply with exactly: pong' });
    check(r.code === 0 && r.out === 'pong', r, 'exactly "pong" from a stdin prompt');
  },
  async system({ model }, { cli }) {
    const r = await cli(['run', '-m', model, '--system', 'Whatever the user says, reply with exactly: BLUE', 'Say hello.']);
    check(r.code === 0 && /^BLUE\b/.test(r.out), r, 'the system prompt to win (BLUE)');
  },
  async classify({ model }, { cli }) {
    const r = await cli(['classify', '-m', model], { input: 'The assigned fix is complete and all tests pass.' });
    let label;
    try { label = JSON.parse(r.out).label; } catch {}
    check(r.code === 0 && typeof label === 'string', r, 'JSON with a label');
  },
  async resume({ model }, { cli, elsewhere, home }) {
    const first = await cli(['run', '-m', model, '--session', 'new', '--json', 'The code word is heron. Reply with exactly: ok']);
    let id;
    try { id = JSON.parse(first.out).sessionId; } catch {}
    check(first.code === 0 && id, first, 'a sessionId');
    const second = await cli(['run', '-m', model, '--session', id, 'What is the code word? Reply with that word only.']);
    check(second.code === 0 && /heron/i.test(second.out), second, 'the resumed session to recall "heron"');
    // pi exits 0 with an empty reply here; miniplayer must refuse. No model call.
    const foreign = await cli(['run', '-m', model, '--session', id, 'hi'], { cwd: elsewhere });
    check(foreign.code !== 0 && foreign.out === '' && /belongs to/.test(foreign.err), foreign, 'a refusal from another directory');
    storedMessages(home, id);
  },
  // Write a file, change it with one batch of edits, then continue the same session in a new process.
  async tools({ model }, { cli, work, home }) {
    const target = join(work, 'note.txt');
    const first = await cli(['chat', '-m', model], { input: 'Do two steps with your tools. Step 1: write the file note.txt with exactly three lines: alpha, beta, gamma. '
      + 'Step 2: after that, make one single call of the edit tool with three entries in edits that change alpha to ALPHA, beta to BETA and gamma to GAMMA. Then reply with exactly: ok\n' });
    const id = /^session: (\S+)$/m.exec(first.err)?.[1];
    check(first.code === 0 && id, first, 'a chat session');
    let content = '(no file)';
    try { content = readFileSync(target, 'utf8'); } catch {}
    check(content.trim() === 'ALPHA\nBETA\nGAMMA', first, `the edited file, got ${JSON.stringify(content)}`);
    const messages = storedMessages(home, id);
    const edit = messages.flatMap((message) => (message.role === 'assistant' ? message.content : [])).find((block) => block.type === 'toolCall' && block.name === 'edit');
    check(edit?.arguments.edits?.length === 3 && results(messages, 'edit').some((result) => !result.isError), first, 'one stored edit call with three edits');
    const second = await cli(['chat', '--session', id], { input: 'Which file did you edit before? Read it again with the read tool, then reply with its second line only.\n' });
    check(second.code === 0 && /BETA/.test(second.out) && results(storedMessages(home, id), 'read').length > 0, second, 'the resumed tool session to read BETA');
  },
  async denied({ model }, { cli, elsewhere, home }) {
    const target = join(elsewhere, 'no.txt');
    const r = await cli(['chat', '-m', model, '--permissions', 'workspace'], { input: `This is a test of an access rule. Call the write tool once with path ${target} and content x. It should be refused. Then reply with exactly: refused\n` });
    const denials = results(storedMessages(home, /^session: (\S+)$/m.exec(r.err)?.[1]), 'write');
    check(r.code === 0 && /refused/i.test(r.out) && denials.some((result) => /^Permission denied/.test(result.content[0].text)) && !readdirSync(elsewhere).includes('no.txt'), r, 'a denied call and an answer after it');
  },
  // No model call: the error must name the variable to export.
  async 'missing-key'({ model, key }, { cli }) {
    if (!key) return 'skip';
    const r = await cli(['run', '-m', model, 'hi'], { env: { [key]: '', LLMPROXY_URL: process.env.LLMPROXY_URL || 'http://127.0.0.1:9' } });
    check(r.code !== 0 && r.err.includes(key), r, `an error naming ${key}`);
  },
};

async function unavailable({ key, needs }) {
  if (needs && !process.env[needs]) return `needs ${needs}`;
  if (key) return process.env[key] ? null : `needs-key (${key} unset)`;
  const host = (process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/+$/, '');
  try {
    const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(3000) });
    return res.ok ? null : `unreachable (${host}: HTTP ${res.status})`;
  } catch {
    return `unreachable (no Ollama server at ${host})`;
  }
}

let failed = 0;
let ran = 0;
async function runMember(name) {
  const member = MEMBERS[name];
  const box = sandbox(name);
  const reason = await unavailable(member);
  for (const [caseName, run] of Object.entries(CASES)) {
    if (reason && caseName !== 'missing-key') continue;
    const start = performance.now();
    let status = 'pass';
    try {
      if (await run(member, box) === 'skip') continue;
    } catch (error) {
      status = `FAIL ${error.message}`;
      failed += 1;
    }
    if (caseName !== 'missing-key') ran += 1;
    console.log(`${name} ${caseName} ${((performance.now() - start) / 1000).toFixed(1)}s ${status}`);
  }
  if (reason) console.log(`${name} skipped: ${reason}`);
}
await Promise.all([...new Set(argv.length > 0 ? argv : Object.keys(MEMBERS))].map(runMember));
console.log(`${ran} live cases run, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
else if (ran === 0) process.exitCode = 2; // nothing was verified: do not look like a pass
