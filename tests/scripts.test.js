import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../scripts/manual-ollama-check.sh', import.meta.url));

test('manual-ollama-check.sh exists, is executable, and passes syntax check', () => {
  const stat = statSync(script);
  assert.ok(stat.isFile(), 'manual-ollama-check.sh must be a file');
  if (process.platform !== 'win32') assert.ok(Boolean(stat.mode & 0o111), 'manual-ollama-check.sh must be executable');

  const bash = process.platform === 'win32' ? join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : 'bash';
  const check = spawnSync(bash, ['-n', script]);
  assert.equal(check.status, 0, `Syntax check failed: ${check.stderr.toString('utf8')}`);
});

const liveCheck = fileURLToPath(new URL('../scripts/live-check.mjs', import.meta.url));

test('live-check.mjs lists provider/model members without calling a model', () => {
  const result = spawnSync(process.execPath, [liveCheck, '--list'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const rows = result.stdout.trim().split('\n').map((line) => line.split('\t'));
  assert.deepEqual(rows.map(([name]) => name), ['ollama', 'ollama-cloud', 'openai', 'anthropic', 'deepseek', 'openrouter',
    'llmproxy-openai', 'llmproxy-anthropic', 'llmproxy-ollama-cloud', 'llmproxy-deepseek', 'llmproxy-openrouter']);
  for (const [name, model] of rows) assert.ok(model.startsWith(`${name.replace('llmproxy-', 'llmproxy/')}/`), `${model} must be a routed id`);
});

test('live-check.mjs rejects an unknown member', () => {
  const result = spawnSync(process.execPath, [liveCheck, 'nosuch'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown member: nosuch/);
});
