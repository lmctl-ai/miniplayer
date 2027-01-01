import './isolate.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { tempDir } from './helpers.js';
import {
  createExternalTools,
  executeExternalTool,
  parseToolConfigItem,
  sanitizeToolName,
  MAX_STDOUT_BYTES,
  MAX_STDERR_BYTES,
} from '../src/external-tools.js';

const faketool = fileURLToPath(new URL('./fixtures/faketool.js', import.meta.url));

const run = async (tool, input) => JSON.parse((await tool.execute(input, {})).content[0].text);

test('sanitizeToolName normalizes tool names to [a-zA-Z0-9_-]', () => {
  assert.equal(sanitizeToolName('lmgit'), 'lmgit');
  assert.equal(sanitizeToolName('my-tool_1'), 'my-tool_1');
  assert.equal(sanitizeToolName('@lmctl-ai/lmgit.js'), '_lmctl-ai_lmgit_js');
  assert.equal(sanitizeToolName('tool.with.dots!'), 'tool_with_dots_');
  assert.equal(sanitizeToolName(''), 'tool');
  assert.equal(sanitizeToolName('   '), 'tool');
});

test('parseToolConfigItem handles strings and objects', () => {
  assert.deepEqual(parseToolConfigItem('lmgit'), {
    command: 'lmgit',
    name: 'lmgit',
    brief: undefined,
  });

  assert.deepEqual(parseToolConfigItem('/usr/bin/faketool.js'), {
    command: '/usr/bin/faketool.js',
    name: 'faketool',
    brief: undefined,
  });

  assert.deepEqual(parseToolConfigItem({
    name: 'custom_git',
    command: 'lmgit',
    brief: 'Git operations',
  }), {
    name: 'custom_git',
    command: 'lmgit',
    brief: 'Git operations',
  });

  assert.throws(() => parseToolConfigItem(null), /Invalid tool config item/);
  assert.throws(() => parseToolConfigItem(123), /Invalid tool config item/);
});

test('no configured tools means no tools', () => {
  for (const config of [undefined, null, []]) assert.deepEqual(createExternalTools(config), []);
});

test('external tool executes successfully and captures argv exactness without shell expansion', async () => {
  const [tool] = createExternalTools([{ name: 'faketool', command: faketool }]);
  assert.equal(tool.name, 'faketool');

  // Normal execution
  const res1 = await run(tool, { args: ['echo', 'hello', 'world'] });
  assert.equal(res1.exit_code, 0);
  assert.equal(res1.stdout, 'hello world\n');
  assert.equal(res1.stderr, '');
  assert.equal(res1.truncated, false);

  // Shell metacharacters must not be expanded or executed
  const res2 = await run(tool, { args: ['echo', 'a; rm -rf /; echo b'] });
  assert.equal(res2.exit_code, 0);
  assert.equal(res2.stdout, 'a; rm -rf /; echo b\n');
  assert.equal(res2.stderr, '');
  assert.equal(res2.truncated, false);
});

test('external tool passes stdin to child process', async () => {
  const [tool] = createExternalTools([faketool]);
  const res = await run(tool, {
    args: ['echo'],
    stdin: 'custom input data',
  });
  assert.equal(res.exit_code, 0);
  assert.equal(res.stdout, 'stdin:custom input data\n');
  assert.equal(res.stderr, '');
  assert.equal(res.truncated, false);
});

test('external tool captures non-zero exit code and stderr', async () => {
  const [tool] = createExternalTools([faketool]);
  const res = await run(tool, { args: ['fail', 'something went wrong'] });
  assert.equal(res.exit_code, 1);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, 'error: something went wrong\n');
  assert.equal(res.truncated, false);
});

test('external tool bounds stdout to 256 KiB and sets truncated flag', async () => {
  const [tool] = createExternalTools([faketool]);
  const res = await run(tool, { args: ['big', 'stdout', '300000'] });
  assert.equal(res.exit_code, 0);
  assert.equal(Buffer.byteLength(res.stdout, 'utf8'), MAX_STDOUT_BYTES);
  assert.equal(res.truncated, true);
});

test('external tool bounds stderr to 64 KiB and sets truncated flag', async () => {
  const [tool] = createExternalTools([faketool]);
  const res = await run(tool, { args: ['big', 'stderr', '100000'] });
  assert.equal(res.exit_code, 0);
  assert.equal(Buffer.byteLength(res.stderr, 'utf8'), MAX_STDERR_BYTES);
  assert.equal(res.truncated, true);
});

test('external tool spawn failure (ENOENT) returns tool error result rather than crashing', async () => {
  const [tool] = createExternalTools(['nonexistent-binary-that-should-never-exist-xyz']);
  const res = await run(tool, { args: ['test'] });
  assert.equal(res.exit_code, null);
  assert.equal(res.stdout, '');
  assert.ok(res.stderr.includes('ENOENT') || res.stderr.includes('spawn'));
  assert.equal(res.truncated, false);
});

test('a failing tool is an error result, and a result can be cut to fit the model', async () => {
  const [tool] = createExternalTools([faketool]);
  assert.equal((await tool.execute({ args: ['fail', 'x'] }, {})).isError, true);
  assert.equal((await tool.execute({ args: ['echo', 'x'] }, {})).isError, undefined);
  const { content: [{ text }] } = await tool.execute({ args: ['big', 'stdout', '5000'] }, { maxResultBytes: 1000 });
  assert.match(text, /^\{"exit_code":0,"stdout":"X+\n\[Result cut to 1000 bytes/);
});

test('external tool abort cancels in-flight execution, throws AbortError, and preserves partial output', async (t) => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const [tool] = createExternalTools([faketool]);
  const marker = join(tempDir(t), 'ready');

  const promise = tool.execute({ args: ['sleep', '10000', 'partial-line', marker] }, { signal: controller.signal });
  while (!existsSync(marker)) await delay(20, undefined, { signal: t.signal });
  await delay(50);
  controller.abort();

  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'AbortError');
    assert.match(err.message, /partial-line[\s\S]*The tool operation was aborted/);
    return true;
  });
});

test('pre-aborted signal throws immediately without spawning', async () => {
  const controller = new AbortController();
  controller.abort();
  const [tool] = createExternalTools([faketool]);

  await assert.rejects(tool.execute({ args: ['echo', 'hi'] }, { signal: controller.signal }), { name: 'AbortError' });
});

test('external tool handles tool early exit with large stdin without EPIPE crash', async () => {
  const [tool] = createExternalTools([faketool]);
  const largeStdin = 'a'.repeat(2 * 1024 * 1024); // 2 MiB
  const res = await run(tool, {
    args: ['fail', 'immediate failure'],
    stdin: largeStdin,
  });
  assert.equal(res.exit_code, 1);
  assert.equal(res.stdout, '');
  assert.ok(res.stderr.includes('immediate failure'));
});


test('JavaScript file tools preserve argv literally without a shell', async () => {
  const { toolSpawnSpec } = await import('../src/external-tools.js');
  const args = ['a b', '"quoted"', 'trailing\\', '$(not-a-command)', ''];
  assert.deepEqual(toolSpawnSpec(faketool, args), { command: process.execPath, args: [faketool, ...args] });
  assert.deepEqual(toolSpawnSpec('ordinary-tool', args), { command: 'ordinary-tool', args });
  assert.deepEqual(toolSpawnSpec(faketool, args, true), { command: 'node', args: [faketool, ...args] });
  const result = await run(createExternalTools([faketool])[0], { args: ['echo', ...args] });
  assert.equal(result.exit_code, 0);
  assert.equal(result.stdout, args.join(' ') + '\n');
});
