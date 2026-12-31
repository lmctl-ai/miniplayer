import './isolate.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadConfig } from '../src/config.js';
import { createPolicy } from '../src/permissions.js';
import { isInside, resolveToolPath } from '../src/tools/paths.js';

const NAMES = ['read', 'edit', 'write', 'bash', 'custom'];

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'miniplayer-perm-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'work');
  for (const dir of ['work', 'extra', 'other']) mkdirSync(join(root, dir));
  const policy = (permissions, options) => createPolicy({ permissions, cwd, ...options });
  return { root, cwd, policy };
}

test('levels decide which tools exist', async (t) => {
  const { policy } = setup(t);
  const allowed = async (...args) => { const p = await policy(...args); return NAMES.filter(p.allowed); };
  assert.deepEqual(await allowed(), NAMES);
  assert.deepEqual(await allowed({ level: 'workspace' }), ['read', 'edit', 'write']);
  assert.deepEqual(await allowed({ level: 'read-only' }), ['read']);
  assert.deepEqual(await allowed({ level: 'workspace', tools: { bash: 'allow', write: 'deny' } }), ['read', 'edit', 'bash']);
  // The flag replaces the level and is a ceiling for "allow"; "deny" always holds.
  assert.deepEqual(await allowed({ tools: { bash: 'allow', read: 'deny' } }, { level: 'workspace' }), ['edit', 'write']);
  await assert.rejects(policy({}, { level: 'root' }), /--permissions must be one of read-only, workspace, full/);
});

test('below full, paths must be inside the session directory or a configured root', async (t) => {
  const { root, cwd, policy } = setup(t);
  const p = await policy({ level: 'workspace', roots: ['../extra'] });
  const check = async (name, path) => p.check(name, await resolveToolPath(path, cwd));
  await check('write', 'new/deep/file');
  await check('read', join(root, 'extra', 'x'));
  await assert.rejects(check('read', '../other/x'), /Permission denied: .*other.x is outside the directories permission level "workspace" allows/);
  await assert.rejects(check('write', `${cwd}-sibling`), /outside/);
  assert.throws(() => p.check('bash'), /the bash tool is not allowed at permission level "workspace"/);
  const denied = await policy({ tools: { write: 'deny' } });
  assert.throws(() => denied.check('write', cwd), /denied by permissions\.tools\.write/);
  (await policy()).check('write', '/anywhere');
});

test('linked directories cannot lead outside, even to a new path', async (t) => {
  const { root, cwd, policy } = setup(t);
  symlinkSync(join(root, 'other'), join(cwd, 'dir'), process.platform === 'win32' ? 'junction' : 'dir');
  const p = await policy({ level: 'workspace' });
  for (const path of ['dir/x', 'dir/deep/new']) {
    await assert.rejects(async () => p.check('write', await resolveToolPath(path, cwd)), /outside/, path);
  }
});

test('dangling file symlinks cannot lead outside and symlink loops fail', {
  skip: process.platform === 'win32' && 'Creating file symlinks on Windows requires Developer Mode or elevated privileges',
}, async (t) => {
  const { root, cwd, policy } = setup(t);
  symlinkSync(join(root, 'other', 'new'), join(cwd, 'dangling'));
  symlinkSync('loop', join(cwd, 'loop'));
  symlinkSync(join(cwd, 'inner'), join(cwd, 'fine'));
  const p = await policy({ level: 'workspace' });
  assert.equal(await resolveToolPath('dangling', cwd), join(root, 'other', 'new'));
  await assert.rejects(async () => p.check('write', await resolveToolPath('dangling', cwd)), /outside/);
  await assert.rejects(resolveToolPath('loop', cwd), /ELOOP/);
  p.check('write', await resolveToolPath('fine', cwd));
});

test('below full, miniplayer\'s own config and sessions cannot be changed', async (t) => {
  const { cwd, policy } = setup(t);
  writeFileSync(join(cwd, 'config.json'), '{}');
  const options = { protectedPaths: [join(cwd, 'config.json'), join(cwd, 'sessions')] };
  const p = await policy({ level: 'workspace' }, options);
  for (const path of ['config.json', 'sessions/a/b.jsonl']) {
    assert.throws(() => p.check('edit', join(cwd, path)), /miniplayer's own config or sessions/);
    p.check('read', join(cwd, path));
  }
  (await policy({}, options)).check('edit', join(cwd, 'config.json'));
});

test('path spellings', async (t) => {
  const { cwd } = setup(t);
  assert.equal(await resolveToolPath('~', cwd), realpathSync(homedir()));
  assert.equal(await resolveToolPath(new URL(`file://${cwd}/a%20b`).href, cwd), join(cwd, 'a b'));
  assert.equal(isInside('/a/b', '/a/b/..c'), true);
  assert.equal(isInside('/a/b', '/a/bc'), false);
  assert.equal(isInside('/a/b', '/a'), false);
});

test('a permissions mistake in the config is an error, never a silent default', async (t) => {
  const { cwd } = setup(t);
  const load = (config) => { writeFileSync(join(cwd, 'c.json'), JSON.stringify(config)); return loadConfig(join(cwd, 'c.json')); };
  const good = { tools: [{ name: 'gh', command: 'gh' }], permissions: { level: 'workspace', roots: ['~/x'], tools: { bash: 'allow', gh: 'deny' } } };
  assert.deepEqual((await load(good)).permissions, good.permissions);
  for (const [permissions, message] of [
    [{ level: 'none' }, /permissions\.level must be one of/], [{ tools: { bsh: 'deny' } }, /unknown tool "bsh"/], [{ tools: { bash: 'no' } }, /must be "allow" or "deny"/],
    [{ roots: 'x' }, /roots must be an array/], [{ levl: 'full' }, /unknown field "levl"/], ['full', /must be an object/],
  ]) await assert.rejects(load({ permissions }), message);
  await assert.rejects(load({ tools: [{ name: 'bash', command: 'x' }] }), /"bash" is a built-in tool/);
});

test('a new path may be many directories deep', async () => {
  const deep = join(tmpdir(), 'missing', ...Array(60).fill('d'), 'f');
  assert.equal(await resolveToolPath(deep, tmpdir()), join(realpathSync(tmpdir()), 'missing', ...Array(60).fill('d'), 'f'));
});
