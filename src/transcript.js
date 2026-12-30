// Session transcripts: append-only JSONL in pi's v3 session format, one file per session under
// <home>/sessions/--<encoded cwd>--/<timestamp>_<uuidv7>.jsonl, so pi's own tools can read them.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { MiniplayerError } from './errors.js';

const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const LOCK_WAIT_MS = 1000;
const LOCK_POLL_MS = 50;
const UNREADABLE_LOCK_MS = 10_000;

export function sessionHome(env = process.env) {
  return resolve(env.MINIPLAYER_HOME || join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'miniplayer'));
}
export const sessionsDirectory = (env) => join(sessionHome(env), 'sessions');

function uuidv7() {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

const encodeDirectory = (cwd) => `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;

export function sameDirectory(a, b) {
  const canonical = (path) => {
    let real = path;
    try { real = realpathSync(path); } catch { /* compare as written */ }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return a === b || canonical(a) === canonical(b);
}

function readEntries(path) {
  const text = readFileSync(path, 'utf8');
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    // Pi skips lines it cannot parse too: a crash can leave half of one.
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object') entries.push(entry);
    } catch { /* skip */ }
  }
  const header = entries.shift();
  if (header?.type !== 'session' || typeof header.id !== 'string' || typeof header.cwd !== 'string') {
    throw new MiniplayerError(`${path} is not a session file`);
  }
  if (header.version !== 3) throw new MiniplayerError(`${path} has unsupported session version ${header.version ?? 1}`);
  return { header, entries, bytes: Buffer.byteLength(text), endsWithNewline: text.endsWith('\n') };
}

function sessionFiles(directory) {
  const list = (path) => { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } };
  return list(directory).filter((dir) => dir.isDirectory())
    .flatMap((dir) => list(join(directory, dir.name)).filter((file) => file.name.endsWith('.jsonl')).map((file) => join(directory, dir.name, file.name)));
}

export class Transcript {
  constructor({ path, header, entries = [] }) {
    Object.assign(this, { path, header, entries, bytes: 0, endsWithNewline: true, ids: new Set(entries.map((entry) => entry.id)) });
  }

  /** A new session. Nothing is written until its first user message; without a directory nothing ever is. */
  static create({ directory, cwd }) {
    const id = uuidv7();
    const timestamp = new Date().toISOString();
    const path = directory ? join(directory, encodeDirectory(cwd), `${timestamp.replace(/[:.]/g, '-')}_${id}.jsonl`) : null;
    return new Transcript({ path, header: { type: 'session', version: 3, id, timestamp, cwd } });
  }

  static open({ directory, id, cwd }) {
    if (typeof id !== 'string' || !SESSION_ID.test(id)) throw new MiniplayerError('Invalid session id');
    const path = sessionFiles(directory).find((file) => file.endsWith(`_${id}.jsonl`));
    if (!path) {
      if (existsSync(join(directory, `${id}.json`))) throw new MiniplayerError(`Session ${id} was written by miniplayer 2 and cannot be resumed`);
      throw new MiniplayerError(`Session ${id} does not exist`);
    }
    const transcript = new Transcript({ path, header: null });
    transcript.reload();
    if (!sameDirectory(transcript.cwd, cwd)) throw new MiniplayerError(`Session ${id} belongs to ${transcript.cwd}, not ${cwd}`);
    return transcript;
  }

  get id() { return this.header.id; }
  get cwd() { return this.header.cwd; }

  /** Pick up what another process appended. Only useful while holding the lock. */
  reload() {
    if (!this.path || !existsSync(this.path) || (this.header && statSync(this.path).size === this.bytes)) return;
    Object.assign(this, readEntries(this.path));
    this.ids = new Set(this.entries.map((entry) => entry.id));
  }

  append(type, fields) {
    let id;
    do { id = randomUUID().slice(0, 8); } while (this.ids.has(id));
    const entry = { type, id, parentId: this.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), ...fields };
    // A file deleted while this session is open is written again in full: without its header it could not be opened.
    const started = this.bytes > 0 && existsSync(this.path);
    if (!started && this.bytes > 0) Object.assign(this, { bytes: 0, endsWithNewline: true, rewrite: true });
    if (this.path && (started || this.rewrite || (type === 'message' && fields.message.role === 'user'))) {
      const pending = started ? [entry] : [this.header, ...this.entries, entry];
      // A half-written last line must not swallow this entry.
      const text = `${this.endsWithNewline ? '' : '\n'}${pending.map((item) => `${JSON.stringify(item)}\n`).join('')}`;
      if (started) appendFileSync(this.path, text);
      else {
        this.makeDirectory();
        writeFileSync(this.path, text, { flag: 'wx', mode: 0o600 });
      }
      this.bytes += Buffer.byteLength(text);
      this.endsWithNewline = true;
      this.rewrite = false;
    }
    this.entries.push(entry);
    this.ids.add(id);
    return entry;
  }

  appendMessage(message) { return this.append('message', { message: { ...message, timestamp: message.timestamp ?? Date.now() } }); }

  /** The entries from the root to the last one written: an abandoned branch in the file is not on it. */
  activePath() {
    const byId = new Map(this.entries.map((entry) => [entry.id, entry]));
    const path = [];
    for (let entry = this.entries.at(-1); entry && byId.delete(entry.id); entry = byId.get(entry.parentId)) path.push(entry);
    return path.reverse();
  }

  /** The `provider/model` that last answered here. */
  get lastModel() {
    const last = this.activePath().findLast((entry) => entry.type === 'model_change');
    return last ? `${last.provider}/${last.modelId}` : undefined;
  }

  makeDirectory() {
    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const dir of [dirname(directory), directory]) try { chmodSync(dir, 0o700); } catch { /* not ours to change */ }
  }

  /** One writer per session. A lock whose process is gone is taken over; a live owner is waited for briefly. */
  async lock() {
    if (!this.path) return () => {};
    this.makeDirectory();
    const release = await acquireLock(`${this.path}.lock`, this.id);
    try { this.reload(); } catch (error) { release(); throw error; }
    return release;
  }
}

/** When a process started, so that a reused pid is not mistaken for the lock's owner. Null when unknown. */
function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    }
    // ps writes local time in the caller's language, and two processes must get the same text.
    if (process.platform === 'darwin') return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).trim() || null;
  } catch { /* unknown */ }
  return null;
}

/** The lock field for that time. macOS locks from before it was fixed to UTC have `start`, which cannot be compared. */
const startField = () => (process.platform === 'darwin' ? 'startUtc' : 'start');

function isAlive(owner) {
  const { pid } = owner;
  const start = owner[startField()];
  try { process.kill(pid, 0); } catch (error) { if (error.code !== 'EPERM') return false; }
  const current = processStart(pid);
  return !start || !current || current === start;
}

function readLock(path) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return null; }
  try {
    const owner = JSON.parse(text);
    if (Number.isInteger(owner.pid) && owner.pid > 0) return { text, alive: isAlive(owner) };
  } catch { /* half-written */ }
  try { return { text, alive: Date.now() - statSync(path).mtimeMs < UNREADABLE_LOCK_MS }; } catch { return null; }
}

/** Create the lock with its content in one step; false when it exists. */
function createLock(path, text) {
  const temporary = `${path}.${randomUUID()}`;
  writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    // A file system without hard links.
    try { writeFileSync(path, text, { flag: 'wx', mode: 0o600 }); return true; } catch (second) {
      if (second.code === 'EEXIST') return false;
      throw second;
    }
  } finally { rmSync(temporary, { force: true }); }
}

/**
 * Remove a dead owner's lock; true when it is worth trying again at once. Only the holder of the guard named after that
 * lock's content may remove it, so a lock created since it was read is never touched. A guard left by a crash is a dead
 * owner's lock like any other.
 */
function removeStale(path, text, mine) {
  const guard = `${path}.${createHash('sha256').update(text).digest('hex').slice(0, 12)}`;
  if (!createLock(guard, mine)) {
    const holder = readLock(guard);
    return Boolean(holder && !holder.alive) && removeStale(guard, holder.text, mine);
  }
  try {
    const current = readLock(path);
    if (current?.text === text && !current.alive) rmSync(path, { force: true });
  } finally { rmSync(guard, { force: true }); }
  return true;
}

async function acquireLock(path, id) {
  const mine = JSON.stringify({ pid: process.pid, [startField()]: processStart(process.pid), nonce: randomUUID() });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (createLock(path, mine)) break;
    const owner = readLock(path);
    if (owner && !owner.alive && removeStale(path, owner.text, mine)) continue;
    if (Date.now() >= deadline) throw new MiniplayerError(`Session ${id} is busy: another process is using it. Only if no miniplayer is using this session, delete the stale lock ${path}`);
    await new Promise((done) => setTimeout(done, LOCK_POLL_MS));
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    try { if (readFileSync(path, 'utf8') === mine) rmSync(path, { force: true }); } catch { /* already gone */ }
  };
}

/** The sessions of one directory, newest first. */
export function listSessions({ directory, cwd }) {
  const sessions = [];
  for (const path of sessionFiles(directory)) {
    let file;
    try { file = readEntries(path); } catch { continue; }
    if (!sameDirectory(file.header.cwd, cwd)) continue;
    const messages = file.entries.filter((entry) => entry.type === 'message').map((entry) => entry.message);
    const model = file.entries.filter((entry) => entry.type === 'model_change').at(-1);
    const first = messages.find((message) => message?.role === 'user');
    sessions.push({
      id: file.header.id,
      time: file.entries.at(-1)?.timestamp ?? file.header.timestamp,
      model: model ? `${model.provider}/${model.modelId}` : null,
      messages: messages.filter((message) => message?.role === 'user' || message?.role === 'assistant').length,
      firstMessage: contentText(first?.content),
    });
  }
  return sessions.sort((a, b) => (a.time < b.time ? 1 : -1));
}

export function contentText(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n');
}
