import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { tap } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';
import { signalGroup } from '../src/external-tools.js';

const script = fileURLToPath(import.meta.url);

if (process.argv[2] === '--runner') {
  const tests = run({ files: process.argv.slice(3), concurrency: 4, timeout: 60000 });
  tests.on('test:fail', () => { process.exitCode = 1; });
  await pipeline(tests.compose(tap), process.stdout, { end: false });
} else {
  const directory = new URL('../tests/', import.meta.url);
  const files = readdirSync(directory).filter(name => name.endsWith('.test.js')).sort()
    .map(name => fileURLToPath(new URL(name, directory)));
  const requested = process.argv.slice(2).map(name => resolve(name));
  if (requested.some(name => !files.includes(name))) {
    throw new Error('Usage: npm test [-- tests/file.test.js ...]');
  }
  const child = spawn(process.execPath, [script, '--runner', ...(requested.length ? requested : files)], {
    stdio: 'inherit', detached: process.platform !== 'win32',
  });
  // Node's per-test timer cannot interrupt a synchronous hang or an orphaned handle.
  const watchdog = setTimeout(() => {
    console.error('Test suite timed out after 240 seconds');
    process.exitCode = 1;
    signalGroup(child, 'SIGKILL');
  }, 240000);
  try {
    const [code] = await once(child, 'close');
    process.exitCode ??= code ?? 1;
  } finally { clearTimeout(watchdog); }
}
