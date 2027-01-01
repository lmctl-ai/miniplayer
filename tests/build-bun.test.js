import './isolate.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ALL_TARGETS, buildTargets, findBun, resolveBuildMetadata } from '../scripts/build-bun.mjs';
import { readSessions } from './helpers.js';

test('ALL_TARGETS defines all 5 cross-compilation targets with correct names', () => {
  const ids = ALL_TARGETS.map(t => t.id);
  assert.deepEqual(ids, ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'windows-x64']);

  const expectedFiles = {
    'linux-x64': 'miniplayer-linux-x64',
    'linux-arm64': 'miniplayer-linux-arm64',
    'darwin-arm64': 'miniplayer-darwin-arm64',
    'darwin-x64': 'miniplayer-darwin-x64',
    'windows-x64': 'miniplayer-windows-x64.exe',
  };

  for (const t of ALL_TARGETS) {
    assert.equal(t.outfile, expectedFiles[t.id]);
  }
});

function bunAvailable() {
  try { return Boolean(findBun()); } catch { return false; }
}
const canBuildLinuxX64 = bunAvailable() && process.platform === 'linux' && process.arch === 'x64';
const skipBun = bunAvailable() ? false : 'bun is not installed (optional release tooling)';
const skipBuild = canBuildLinuxX64 ? false : 'needs bun on a linux-x64 host to build and run the standalone binary';

test('findBun locates a valid bun executable', { skip: skipBun }, () => {
  const bun = findBun();
  assert.ok(bun && existsSync(bun), `bun executable must exist: ${bun}`);
  const version = execFileSync(bun, ['--version'], { encoding: 'utf8' }).trim();
  assert.match(version, /^\d+\.\d+\.\d+/, 'bun must return version string');
});

test('resolveBuildMetadata derives version and git information', () => {
  const meta = resolveBuildMetadata();
  assert.match(meta.version, /^\d+\.\d+\.\d+/, 'version must match semver');
  assert.equal(typeof meta.isDirty, 'boolean');
  assert.equal(typeof meta.isTagged, 'boolean');
  assert.equal(typeof meta.gitSha, 'string');
});

test('buildTargets builds linux-x64 standalone binary and creates SHA256SUMS', { timeout: 30000, skip: skipBuild }, async () => {
  const outdir = mkdtempSync(join(tmpdir(), 'miniplayer-build-test-'));
  try {
    const linuxTarget = ALL_TARGETS.filter(t => t.id === 'linux-x64');
    const built = await buildTargets({
      outdir,
      targets: linuxTarget,
      metadata: {
        version: '9.9.9',
        gitSha: 'testsha',
        isDirty: false,
        isTagged: true,
      },
    });

    assert.equal(built.length, 1);
    const binPath = join(outdir, 'miniplayer-linux-x64');
    assert.ok(existsSync(binPath), 'binary must exist');

    const shaPath = join(outdir, 'SHA256SUMS');
    assert.ok(existsSync(shaPath), 'SHA256SUMS must exist');
    const shaContent = readFileSync(shaPath, 'utf8');
    assert.match(shaContent, /^[0-9a-f]{64}\s+miniplayer-linux-x64$/m);

    // Verify binary execution in isolated environment without Node
    const verRes = execFileSync(binPath, ['--version'], {
      env: { PATH: '/usr/bin:/bin', HOME: outdir },
      encoding: 'utf8',
    }).trim();
    assert.equal(verRes, 'miniplayer 9.9.9');

    const helpRes = execFileSync(binPath, ['--help'], {
      env: { PATH: '/usr/bin:/bin', HOME: outdir },
      encoding: 'utf8',
    });
    assert.match(helpRes, /^Usage:/);

    // A folder's own .env and bunfig.toml are not loaded.
    writeFileSync(join(outdir, 'bunfig.toml'), 'preload = ["./preload.js"]\n');
    writeFileSync(join(outdir, 'preload.js'), 'console.log("PRELOADED");\n');
    writeFileSync(join(outdir, '.env'), 'LLMPROXY_URL=http://127.0.0.1:1\n');
    writeFileSync(join(outdir, 'catalog.json'), '{"schema_version":1,"records":[]}');
    const providers = execFileSync(binPath, ['providers'], {
      cwd: outdir, env: { PATH: '/usr/bin:/bin', HOME: outdir, MINIPLAYER_CATALOG: join(outdir, 'catalog.json') }, encoding: 'utf8',
    });
    assert.doesNotMatch(providers, /PRELOADED|llmproxy/);

    // Offline run CLI smoke
    const runRes = execFileSync(binPath, ['run', '-m', 'mock/Echo', 'smoke test'], {
      env: { PATH: '/usr/bin:/bin', HOME: outdir },
      encoding: 'utf8',
    }).trim();
    assert.equal(runRes, 'smoke test');

    // Run a real resize with no installed package files next to the standalone executable.
    copyFileSync(new URL('./fixtures/images/wide.png', import.meta.url), join(outdir, 'wide.png'));
    execFileSync(binPath, ['chat', '-m', 'mock/Tools', '--no-context-files', '--no-wrapup'], {
      cwd: outdir,
      env: { PATH: '/usr/bin:/bin', HOME: outdir, MINIPLAYER_HOME: outdir },
      input: `${JSON.stringify([{ name: 'read', input: { path: 'wide.png' } }])}\n`,
      stdio: 'pipe',
    });
    const [{ messages }] = readSessions(outdir);
    const [note, image] = messages.find((m) => m.role === 'toolResult').content;
    assert.match(note.text, /Resized from 2000x16 to 1600x13 pixels/);
    assert.equal(image.mimeType, 'image/png');
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
});
