import './isolate.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { acpClient, bin, faketool, modelServer, tempDir } from './helpers.js';

const isSummary = (request) => /^You are a context summarization assistant/.test(request.messages[0].content);

async function setup(t) {
  const cwd = tempDir(t);
  writeFileSync(join(cwd, 'config.json'), JSON.stringify({ compact: { thresholdTokens: 1 }, tools: [{ name: 'faketool', command: faketool }] }));
  const { requests, env } = await modelServer(t, (request) => (isSummary(request) ? 'Compacted context summary' : 'Turn reply'));
  return { cwd, requests, env: { ...env, MINIPLAYER_HOME: cwd, MINIPLAYER_CONFIG: join(cwd, 'config.json') } };
}

function verify({ cwd, requests }) {
  const summaries = requests.filter(isSummary);
  assert.equal(summaries.length, 2);
  assert.ok(summaries.every((request) => request.tools === undefined), 'a summary request carries no tools');
  const last = requests.at(-1);
  assert.ok(last.tools.some((tool) => tool.function.name === 'faketool'));
  assert.match(JSON.stringify(last.messages), /Compacted context summary.*three/);
  assert.equal(existsSync(join(cwd, 'durable-memory')), false, 'nothing is written into the project');
}

test('ACP compacts a long session through a real request', { timeout: 15000 }, async (t) => {
  const context = await setup(t);
  const client = acpClient(t, context);
  await client.request('initialize', { protocolVersion: 1 });
  const { sessionId } = await client.request('session/new', { cwd: context.cwd, mcpServers: [] });
  for (const text of ['one', 'two', 'three']) await client.prompt(sessionId, text);
  verify(context);
});

test('chat compacts a long session through a real request', { timeout: 15000 }, async (t) => {
  const context = await setup(t);
  const child = spawn(process.execPath, [bin, 'chat', '-m', 'ollama/qwen2.5:14b', '--no-wrapup'], { cwd: context.cwd, env: context.env });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end('one\ntwo\nthree\n/exit\n');
  await once(child, 'close');
  verify(context);
  assert.match(stderr, /\[compacted: \d+ -> \d+ tokens\]/);
});
