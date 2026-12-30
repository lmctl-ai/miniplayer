// Enumerate tests explicitly: Node 20 and Windows cmd do not expand the same globs.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const files = readdirSync(new URL('../tests/', import.meta.url))
  .filter(name => name.endsWith('.test.js')).sort().map(name => `tests/${name}`);
// Sessions that tests do not place themselves must not land in the developer's own data directory.
const home = mkdtempSync(join(tmpdir(), 'miniplayer-test-home-'));
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env: { ...process.env, MINIPLAYER_HOME: home } });
rmSync(home, { recursive: true, force: true });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
