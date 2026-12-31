import './isolate.js';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { MAX_CONTEXT_FILE_BYTES, loadContextFiles, promptSections } from '../src/context.js';
import { WRAP_UP_PROMPT } from '../src/cli.js';
import { main } from '../src/index.js';
import { writeSessionNotes } from '../src/notes.js';
import { createPolicy } from '../src/permissions.js';
import { createProxyRecord } from '../src/providers.js';
import { createTools } from '../src/tools/index.js';
import { faketool, memoryIo, readSessions, routed, tempDir } from './helpers.js';

const record = routed('ollama/qwen2.5:14b');

test('the prompt names the tools that exist, the rules, the model and the directory', () => {
  const sections = promptSections({ cwd: '/work', tools: createTools(), record, files: [{ path: '/work/AGENTS.md', content: 'Be kind.' }] });
  assert.deepEqual(Object.keys(sections), ['preamble', 'tools', 'rules', 'project_context', 'model', 'cwd']);
  assert.match(sections.tools, /^<tools>\n- read: Read file contents\n- bash: .*\n- edit: .*\n- write: Create or overwrite files\n\nAdditional tools may be available\.\n<\/tools>$/);
  assert.match(sections.rules, /^<rules>\n- Use bash for file operations like ls, rg, find\n- Use read to examine files instead of cat or sed\.\n/);
  assert.equal(sections.project_context, '<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/work/AGENTS.md">\nBe kind.\n</project_instructions>\n</project_context>');
  assert.equal(sections.model, '<model>\nYou are powered by the model ollama/qwen2.5:14b.\n</model>');
  assert.equal(sections.cwd, '<cwd>\n/work\n</cwd>');
});

test('the prompt shows the id that -m takes, the proxy prefix included, and does not change between turns', () => {
  for (const id of ['llmproxy/anthropic/claude-x', 'openrouter/vendor/fast']) {
    const proxied = id.startsWith('llmproxy/') ? createProxyRecord(id) : routed(id);
    const build = () => promptSections({ cwd: '/work', tools: createTools(), record: proxied });
    assert.equal(build().model, `<model>\nYou are powered by the model ${id}.\n</model>`);
    assert.deepEqual(build(), build());
  }
});

test('without tools the prompt does not mention any', () => {
  assert.doesNotMatch(Object.values(promptSections({ cwd: '/work', tools: [], record })).join('\n'), /tool|bash|command|file/i);
});

function project(t) {
  const root = tempDir(t);
  const cwd = join(root, 'a', 'b');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(root, 'config'));
  const put = (path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); };
  const env = { MINIPLAYER_CONFIG: join(root, 'config', 'config.json'), MINIPLAYER_HOME: join(root, 'home'), PATH: process.env.PATH };
  return { root, cwd, env, put };
}

test('context files come from the config directory, then from the outside in, one per directory', async (t) => {
  const { root, cwd, env, put } = project(t);
  put('config/AGENTS.md', 'mine');
  put('CLAUDE.md', 'outer');
  put('a/AGENTS.md', 'a');
  put('a/AGENTS.override.md', 'a override');
  put('a/b/AGENTS.md', 'x'.repeat(MAX_CONTEXT_FILE_BYTES + 1));
  put('a/b/CLAUDE.md', 'ignored');
  const files = (await loadContextFiles({ cwd, env })).filter(({ path }) => path.startsWith(root));
  assert.deepEqual(files.map(({ path }) => path.slice(root.length + 1)), ['config/AGENTS.md', 'CLAUDE.md', 'a/AGENTS.override.md', 'a/b/AGENTS.md'].map((path) => join(path)));
  assert.equal(files.at(-1).content, `${'x'.repeat(MAX_CONTEXT_FILE_BYTES)}\n[AGENTS.md truncated at 32 KiB]`);
});

test('a file reached twice is used once, and an unreadable one is a warning', { skip: process.platform === 'win32' ? 'This check needs POSIX chmod and file symlinks' : process.getuid?.() === 0 && 'Root can read chmod 000 files' }, async (t) => {
  const { root, cwd, env, put } = project(t);
  put('AGENTS.md', 'same');
  symlinkSync(join(root, 'AGENTS.md'), join(cwd, 'CLAUDE.md'));
  put('a/AGENTS.md', 'secret');
  chmodSync(join(root, 'a', 'AGENTS.md'), 0);
  const warnings = [];
  const files = await loadContextFiles({ cwd, env, warn: (message) => warnings.push(message) });
  assert.deepEqual(files.filter(({ path }) => path.startsWith(root)).map(({ content }) => content), ['same']);
  assert.match(warnings[0], /^Could not read .*AGENTS\.md: EACCES/);
});

/** Run `chat` in a project directory and collect the requests. */
async function chat({ cwd, env }, config, args, lines, generate = async () => 'ok') {
  const requests = [];
  const io = memoryIo(lines.map((line) => `${line}\n`).join(''));
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    const code = await main(['chat', '-m', 'ollama/test', ...args], io, {
      env, loadConfig: async () => config, loadCatalog: async () => [routed('ollama/test')],
      generate: async (request) => { requests.push(request); return generate(request, requests.length); },
    });
    assert.equal(code, 0, io.output().stderr);
  } finally { process.chdir(previous); }
  return { requests, ...io.output() };
}

test('chat sends the sections, and --no-context-files, "contextFiles" and --system change them', async (t) => {
  const context = project(t);
  context.put('a/b/AGENTS.md', 'Agents doc text');
  context.put('a/b/durable-memory/index.md', 'Memory index');
  const system = async (config, ...args) => (await chat(context, config, args, ['hi'])).requests[0].system;
  const normal = await system({});
  assert.match(normal, /^You are a coding assistant running inside miniplayer\..*Agents doc text.*<cwd>/s);
  assert.doesNotMatch(normal, /Memory index/);
  assert.match(await system({ durableMemory: true }, '--no-wrapup'), /Agents doc text.*Memory index.*keep index\.md as a table of contents/s);
  assert.doesNotMatch(await system({}, '--no-context-files'), /Agents doc text/);
  assert.doesNotMatch(await system({ contextFiles: false, durableMemory: true }, '--no-wrapup'), /Agents doc text|Memory index/);
  assert.match(await system({ contextFiles: false }, '--context-files'), /Agents doc text/);
  assert.equal(await system({}, '--system', 'Mine'), 'Mine');
});

test('an edited context file reaches the model at the next turn as a one-section patch', async (t) => {
  const context = project(t);
  context.put('a/b/AGENTS.md', 'version 1');
  const { requests } = await chat(context, {}, [], ['one', 'two', 'three'], async (request, n) => { if (n === 1) context.put('a/b/AGENTS.md', 'version 2'); return 'ok'; });
  assert.match(requests[1].system, /version 2/);
  const systems = readSessions(context.env.MINIPLAYER_HOME)[0].messages.filter((message) => message.role === 'system');
  assert.deepEqual(systems.map((message) => Object.keys(message.sections)), [['preamble', 'tools', 'rules', 'project_context', 'model', 'cwd'], ['project_context']]);
});

test('an external tool can list its operations; one that cannot, or hangs, is described by its brief', { timeout: 15_000 }, async (t) => {
  const context = project(t);
  context.put('hang.js', "#!/usr/bin/env node\nprocess.on('SIGTERM', () => {});\nsetInterval(() => process.stdout.write('X'.repeat(65536)), 10);\n");
  chmodSync(join(context.root, 'hang.js'), 0o755);
  const tools = [{ name: 'faketool', command: faketool }, { name: 'gone', command: 'nonexistent-cmd', brief: 'My brief' }, { name: 'hang', command: join(context.root, 'hang.js') }];
  const { requests: [{ system }] } = await chat(context, { tools }, [], ['hi']);
  assert.match(system, /Operations of faketool, .*\nfaketool echo \[args\.\.\.\]/);
  assert.match(system, /- gone: My brief\n/);
  assert.doesNotMatch(system, /Operations of (gone|hang)/);
  const readOnly = await chat(context, { tools }, ['--permissions', 'read-only'], ['hi']);
  assert.doesNotMatch(readOnly.requests[0].system, /faketool|bash/);
});

test('durableMemory writes notes at compaction and wraps up at the end; by default neither happens', async (t) => {
  const run = async (config, ...args) => {
    const context = project(t);
    const reply = async ({ prompt }) => (/Write notes for future sessions/.test(prompt) ? '# Notes\nUse tabs.' : 'ok');
    const result = await chat(context, { compact: { thresholdTokens: 1 }, ...config }, args, ['one', 'two'], reply);
    const dir = join(context.cwd, 'durable-memory');
    return { ...result, dir, wrapped: result.requests.some(({ prompt }) => prompt === WRAP_UP_PROMPT) };
  };
  const on = await run({ durableMemory: true });
  const [notes] = readdirSync(on.dir).filter((name) => name.endsWith('-session-notes.md'));
  assert.equal(readFileSync(join(on.dir, notes), 'utf8'), '# Notes\nUse tabs.\n');
  assert.match(on.stderr, new RegExp(`\\[compacted: .*, notes: durable-memory/${notes}\\]`));
  assert.equal(on.wrapped, true);
  const off = await run({});
  assert.throws(() => readdirSync(off.dir), /ENOENT/);
  assert.equal(off.wrapped, false);
  assert.throws(() => readdirSync(off.dir), /ENOENT/);
  assert.equal((await run({}, '--wrapup')).wrapped, true);
  assert.equal((await run({ wrapUp: true })).wrapped, true);
  const readOnly = await run({ durableMemory: true }, '--permissions', 'read-only', '--no-wrapup');
  assert.throws(() => readdirSync(readOnly.dir), /ENOENT/, 'a read-only session does not write notes either');
});

test('notes of the same second get their own files, and the index keeps its lines', async (t) => {
  const cwd = tempDir(t);
  mkdirSync(join(cwd, 'durable-memory'));
  writeFileSync(join(cwd, 'durable-memory', 'index.md'), '# Index\n- old');
  const now = new Date('2026-01-31T10:20:30Z');
  assert.equal(await writeSessionNotes(cwd, 'a', { now }), 'durable-memory/2026-01-31-102030-session-notes.md');
  assert.equal(await writeSessionNotes(cwd, 'b', { now }), 'durable-memory/2026-01-31-102030-session-notes-1.md');
  assert.match(readFileSync(join(cwd, 'durable-memory', 'index.md'), 'utf8'), /^# Index\n- old\n- \[2026-01-31-102030-session-notes\.md\]\(.*\): Session notes from 2026-01-31 10:20:30 UTC\n- .*-1\.md/);
});

test('a project cannot link its context files outside the permitted directories', {
  skip: process.platform === 'win32' && 'Creating file symlinks on Windows requires Developer Mode or elevated privileges',
}, async (t) => {
  const outside = tempDir(t);
  writeFileSync(join(outside, 'secret'), 'SECRET');
  const cwd = tempDir(t);
  const env = { MINIPLAYER_CONFIG: join(tempDir(t), 'config.json') };
  symlinkSync(join(outside, 'secret'), join(cwd, 'AGENTS.md'));
  const { reachable } = await createPolicy({ level: 'workspace', cwd });
  const warnings = [];
  assert.deepEqual(await loadContextFiles({ cwd, env, mayRead: reachable, warn: (message) => warnings.push(message) }), []);
  assert.match(warnings.join(), /outside the permitted directories/);
  const { reachable: full } = await createPolicy({ level: 'full', cwd });
  assert.equal((await loadContextFiles({ cwd, env, mayRead: full }))[0].content, 'SECRET');
  // A link beside its target, such as CLAUDE.md -> AGENTS.md, is fine at every level.
  const linked = tempDir(t);
  writeFileSync(join(linked, 'NOTES.md'), 'rules');
  symlinkSync('NOTES.md', join(linked, 'AGENTS.md'));
  assert.equal((await loadContextFiles({ cwd: linked, env, mayRead: () => false }))[0].content, 'rules');
});

test('a project cannot link its notes directory outside the permitted directories', async (t) => {
  const outside = tempDir(t);
  const cwd = tempDir(t);
  const { check } = await createPolicy({ level: 'workspace', cwd });
  symlinkSync(outside, join(cwd, 'durable-memory'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(writeSessionNotes(cwd, 'notes', { check: path => check('write', path) }), /Permission denied/);
  assert.deepEqual(readdirSync(outside), []);
});
