// Imported first by every test file, so that running one file directly cannot touch the developer's session store or
// config either: tests that do not choose their own get an empty temporary home.
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const bun = join(homedir(), '.bun', 'bin', 'bun'); // the build tests look for it under the home directory
if (!process.env.BUN && existsSync(bun)) process.env.BUN = bun;

const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'miniplayer-isolated-')));
process.on('exit', () => rmSync(home, { recursive: true, force: true }));
writeFileSync(join(home, 'config.json'), '{}');
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  XDG_DATA_HOME: join(home, 'data'),
  MINIPLAYER_HOME: join(home, 'store'),
  MINIPLAYER_CONFIG: join(home, 'config.json'),
});
