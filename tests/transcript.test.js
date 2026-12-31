import './isolate.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';

import { contextEntries } from '../src/messages.js';
import { Transcript, listSessions } from '../src/transcript.js';

const user = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = (text) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' });

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'miniplayer-transcript-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, 'custom', 'sessions');
  return { home, directory, create: (cwd = home) => Transcript.create({ directory, cwd }), open: (id, cwd = home) => Transcript.open({ directory, id, cwd }) };
}

test('a session file appears with its first user message, in pi\'s layout', (t) => {
  const { home, directory, create } = setup(t);
  const session = create('/work/my:dir');
  session.append('message', { message: { role: 'system', content: 'x', timestamp: 1 } });
  assert.equal(existsSync(directory), false);
  session.appendMessage(user('hi'));
  session.appendMessage(assistant('hello'));
  assert.equal(basename(dirname(session.path)), '--work-my-dir--');
  assert.match(basename(session.path), new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z_${session.id}\\.jsonl$`));
  const [header, ...entries] = readFileSync(session.path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(Object.keys(header), ['type', 'version', 'id', 'timestamp', 'cwd']);
  assert.equal(header.version, 3);
  assert.deepEqual(entries.map((entry) => entry.message.role), ['system', 'user', 'assistant']);
  assert.deepEqual(entries.map((entry) => entry.parentId), [null, entries[0].id, entries[1].id]);
  assert.ok(entries.every((entry) => /^[0-9a-f]{8}$/.test(entry.id) && Number.isInteger(entry.message.timestamp)));
  if (process.platform !== 'win32') {
    assert.equal(statSync(session.path).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(session.path)).mode & 0o777, 0o700);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
  }
  assert.ok(home);
});

test('open refuses unknown, foreign, old and invalid sessions', (t) => {
  const { home, directory, create, open } = setup(t);
  const session = create();
  session.appendMessage(user('hi'));
  assert.equal(open(session.id).entries.length, 1);
  assert.throws(() => open(session.id, tmpdir()), /belongs to .*, not /);
  assert.throws(() => open('nope'), /does not exist/);
  assert.throws(() => open('../x'), /Invalid session id/);
  writeFileSync(join(directory, 'old.json'), '{}');
  assert.throws(() => open('old'), /written by miniplayer 2/);
  // Directories whose encoded names collide are told apart by the header.
  mkdirSync(join(home, 'a', 'b'), { recursive: true });
  mkdirSync(join(home, 'a-b'));
  const collided = create(join(home, 'a', 'b'));
  collided.appendMessage(user('x'));
  assert.throws(() => open(collided.id, join(home, 'a-b')), /belongs to/);
  assert.deepEqual(listSessions({ directory, cwd: join(home, 'a-b') }), []);
  assert.equal(listSessions({ directory, cwd: join(home, 'a', 'b') }).length, 1);
});

test('the same directory reached through a link is the same directory', (t) => {
  const { home, create, open } = setup(t);
  const session = create();
  session.appendMessage(user('hi'));
  symlinkSync(home, join(home, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(open(session.id, join(home, 'link')).id, session.id);
});

test('a half-written last line is skipped and cannot swallow the next entry', (t) => {
  const { create, open } = setup(t);
  const session = create();
  session.appendMessage(user('one'));
  appendFileSync(session.path, '{"type":"message","id":"dead');
  const resumed = open(session.id);
  resumed.appendMessage(assistant('two'));
  resumed.appendMessage(user('three'));
  const again = open(session.id);
  assert.deepEqual(again.activePath().map((entry) => entry.message.content[0].text), ['one', 'two', 'three']);
  assert.equal(readFileSync(session.path, 'utf8').split('\n').length, 6);
});

test('only the active path counts when a file holds an abandoned branch', (t) => {
  const { create, open } = setup(t);
  const session = create();
  const root = session.appendMessage(user('root'));
  session.appendMessage(assistant('abandoned'));
  appendFileSync(session.path, `${JSON.stringify({ type: 'message', id: 'aaaa0001', parentId: root.id, timestamp: 'x', message: assistant('kept') })}\n`);
  assert.deepEqual(contextEntries(open(session.id).activePath()).map((item) => item.message.content[0].text), ['root', 'kept']);
});

test('one writer at a time: a live owner blocks, a dead one is taken over', { timeout: 20_000 }, async (t) => {
  const { create, open } = setup(t);
  const session = create();
  const release = await session.lock();
  session.appendMessage(user('hi'));
  const other = open(session.id);
  await assert.rejects(other.lock(), (error) => /is busy/.test(error.message)
    && error.message.endsWith(`Only if no miniplayer is using this session, delete the stale lock ${session.path}.lock`));
  // A short overlap is waited out, and the waiter sees what the owner wrote.
  setTimeout(() => { session.appendMessage(assistant('late')); release(); release(); }, 100);
  const second = await other.lock();
  assert.equal(other.entries.length, 2);
  second();

  const lock = `${session.path}.lock`;
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  writeFileSync(lock, JSON.stringify({ pid: child.pid, start: 'x' }));
  (await other.lock())();
  if (process.platform === 'linux') {
    // This pid is alive but started at another time, so it is not the owner.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, start: '1' }));
    (await other.lock())();
  }
  writeFileSync(lock, '');
  await assert.rejects(other.lock(), /is busy/, 'an unreadable fresh lock may still be being written');
  rmSync(lock);
  assert.deepEqual(readdirSync(dirname(session.path)), [basename(session.path)], 'no lock files left behind');
});

test('two waiters cannot both take over a dead owner\'s lock', async (t) => {
  const { create, open } = setup(t);
  const session = create();
  session.appendMessage(user('hi'));
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  writeFileSync(`${session.path}.lock`, JSON.stringify({ pid: child.pid }));
  const results = await Promise.allSettled([open(session.id).lock(), open(session.id).lock(), open(session.id).lock()]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
});

async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return child.pid;
}

test('taking over a stale lock never moves a lock that a live process has created since', async (t) => {
  const { create } = setup(t);
  const session = create();
  session.appendMessage(user('hi'));
  const lock = `${session.path}.lock`;
  const live = JSON.stringify({ pid: process.pid, nonce: 'second' });
  writeFileSync(lock, JSON.stringify({ pid: await deadPid() }));

  const real = { readFileSync: fs.readFileSync, renameSync: fs.renameSync, rmSync: fs.rmSync };
  const restore = () => { Object.assign(fs, real); syncBuiltinESMExports(); };
  t.after(restore);
  let replaced = false;
  // A second process takes the lock over just after the waiter has read the dead one.
  fs.readFileSync = (path, ...rest) => {
    const text = real.readFileSync(path, ...rest);
    if (path === lock && !replaced) { replaced = true; writeFileSync(lock, live); }
    return text;
  };
  // A third creates a lock as soon as the path is free.
  const third = (operation) => (path, ...rest) => {
    operation(path, ...rest);
    if (path === lock) writeFileSync(lock, JSON.stringify({ pid: process.pid, nonce: 'third' }), { flag: 'wx' });
  };
  fs.renameSync = third(real.renameSync);
  fs.rmSync = third(real.rmSync);
  syncBuiltinESMExports();

  await assert.rejects(session.lock(), /is busy/);
  restore();
  assert.ok(replaced);
  assert.equal(readFileSync(lock, 'utf8'), live);
});

test('a takeover waits for a live takeover and survives one that crashed', { timeout: 20_000 }, async (t) => {
  const { create } = setup(t);
  const session = create();
  session.appendMessage(user('hi'));
  const lock = `${session.path}.lock`;
  const pid = await deadPid();
  const guardOf = (path, text) => `${path}.${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
  const stale = JSON.stringify({ pid, nonce: 'stale' });
  const guard = guardOf(lock, stale);
  writeFileSync(lock, stale);
  writeFileSync(guard, JSON.stringify({ pid: process.pid }));
  await assert.rejects(session.lock(), /is busy/);
  assert.equal(readFileSync(lock, 'utf8'), stale);

  // The process taking over died holding its guard, and so did the one that was clearing that guard.
  const crashed = JSON.stringify({ pid, nonce: 'guard' });
  writeFileSync(guard, crashed);
  writeFileSync(guardOf(guard, crashed), JSON.stringify({ pid, nonce: 'guard of guard' }));
  (await session.lock())();
  assert.deepEqual(readdirSync(dirname(session.path)), [basename(session.path)], 'no lock files left behind');
});

// Runs the macOS code wherever ps knows `lstart`; on Linux that is procps, not the BSD ps of a Mac.
test('on macOS a live owner is recognised across time zones, and by locks written before that', { skip: !['linux', 'darwin'].includes(process.platform) && 'Process-start identities are supported on Linux and macOS' }, async (t) => {
  const { create } = setup(t);
  const session = create();
  session.appendMessage(user('hi'));
  const { platform } = process;
  const zone = process.env.TZ;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  });
  process.env.TZ = 'Asia/Tokyo';
  const release = await session.lock();
  assert.ok(JSON.parse(readFileSync(`${session.path}.lock`, 'utf8')).startUtc);
  process.env.TZ = 'America/New_York';
  await assert.rejects(session.lock(), /is busy/);
  release();
  writeFileSync(`${session.path}.lock`, JSON.stringify({ pid: process.pid, start: 'Thu Jan  1 09:00:00 1970' }));
  await assert.rejects(session.lock(), /is busy/);
  writeFileSync(`${session.path}.lock`, JSON.stringify({ pid: process.pid, startUtc: 'Thu Jan  1 00:00:00 1970' }));
  (await session.lock())();
});

test('a session file deleted while the session is open is written again in full', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'miniplayer-deleted-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const transcript = Transcript.create({ directory, cwd: directory });
  transcript.appendMessage({ role: 'user', content: [{ type: 'text', text: 'one' }] });
  rmSync(transcript.path);
  transcript.append('model_change', { provider: 'p', modelId: 'm' });
  transcript.appendMessage({ role: 'user', content: [{ type: 'text', text: 'two' }] });
  const reopened = Transcript.open({ directory, id: transcript.id, cwd: directory });
  assert.deepEqual(reopened.entries, transcript.entries);
});
