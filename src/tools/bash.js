import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, openSync, writeSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';

import { signalGroup } from '../external-tools.js';
import { MAX_BYTES, MAX_LINES, formatSize, tailLines } from './truncate.js';

const MAX_TIMEOUT_SECONDS = 2147483.647;
const IDLE_AFTER_EXIT_MS = 100;

function findShell(env) {
  if (process.platform !== 'win32') return ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash'].find(existsSync) ?? 'sh';
  // A tool may have a reduced environment, but Git Bash is installed on the host.
  const shell = ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']
    .map(key => env[key] ?? process.env[key]).filter(Boolean)
    .map(dir => join(dir, 'Git', 'bin', 'bash.exe')).find(existsSync);
  if (!shell) throw new Error('The bash tool needs Git Bash on Windows, and it was not found. Install Git for Windows, or use the other tools.');
  return shell;
}

/** Keeps the end of the output in memory and, once it is too long to show, all of it in a private temp file. */
class Output {
  constructor(maxBytes) { Object.assign(this, { maxBytes, chunks: [], held: 0, bytes: 0, newlines: 0, lineBytes: 0, lastLineBytes: 0, path: null, fd: null, error: null }); }
  add(chunk) {
    this.bytes += chunk.length;
    let from = 0;
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, from)) {
      this.newlines += 1;
      this.lastLineBytes = this.lineBytes + at - from;
      this.lineBytes = 0;
      from = at + 1;
    }
    this.lineBytes += chunk.length - from;
    this.chunks.push(chunk);
    this.held += chunk.length;
    if (this.fd === null && !this.error && (this.bytes > this.maxBytes || this.newlines > MAX_LINES)) this.spill(this.chunks);
    else if (this.fd !== null) this.spill([chunk]);
    while (this.held - this.chunks[0].length > 2 * MAX_BYTES) this.held -= this.chunks.shift().length;
  }
  spill(chunks) {
    try {
      this.path ??= join(tmpdir(), `miniplayer-bash-${randomBytes(8).toString('hex')}.log`);
      this.fd ??= openSync(this.path, 'wx', 0o600);
      for (const chunk of chunks) writeSync(this.fd, chunk);
    } catch (error) { this.close(); this.error = error; }
  }
  close() { if (this.fd !== null) closeSync(this.fd); this.fd = null; }
  /** The text to show, ending in a note when it is not everything. */
  text() {
    this.close();
    const total = this.newlines + (this.lineBytes > 0 ? 1 : 0);
    const { lines, by, partial } = tailLines(Buffer.concat(this.chunks).toString('utf8'), this.maxBytes);
    const text = lines.join('\n');
    if (!by) return { text };
    const full = this.error ? `Could not save the full output: ${this.error.message}` : `Full output: ${this.path}`;
    const first = total - lines.length + 1;
    const note = partial
      ? `last ${formatSize(Buffer.byteLength(text))} of line ${first} (line is ${formatSize(this.lineBytes || this.lastLineBytes)})`
      : `lines ${first}-${total} of ${total}${by === 'bytes' ? ` (${formatSize(this.maxBytes)} limit)` : ''}`;
    return {
      text: `${text}\n\n[Showing ${note}. ${full}]`,
      details: { truncation: { truncated: by, totalLines: total }, ...(this.error ? {} : { fullOutputPath: this.path }) },
    };
  }
}

export const bash = {
  name: 'bash',
  description: `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${MAX_LINES} lines or ${MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute' },
      timeout: { type: 'number', description: 'Timeout in seconds (optional, no default timeout)' },
    },
    required: ['command'],
  },
  snippet: 'Execute bash commands (ls, grep, find, etc.)',
  guidelines: ['You can inspect MINIPLAYER_* environment variables for current model and session details.'],
  async execute({ command, timeout }, { cwd, env = process.env, signal, maxBytes = MAX_BYTES }) {
    if (timeout !== undefined) {
      if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Invalid timeout: must be a finite number of seconds');
      if (timeout > MAX_TIMEOUT_SECONDS) throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
    }
    if (signal?.aborted) throw new Error('Command aborted');
    if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
    const output = new Output(maxBytes);
    // One pipe for both streams, so their lines arrive in the order they were written.
    const child = spawn(findShell(env), ['-c', `exec 2>&1; ${command}`], {
      cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stopped = null;
    const stop = (reason) => { stopped ??= reason; signalGroup(child, 'SIGKILL'); };
    const onAbort = () => stop('aborted');
    const onExit = () => signalGroup(child, 'SIGKILL'); // a detached group outlives this process otherwise
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    process.once('exit', onExit);
    const timer = timeout !== undefined ? setTimeout(() => stop('timeout'), timeout * 1000) : undefined;
    let exited = null;
    try {
      await new Promise((resolve, reject) => {
        let idle;
        // A background process may hold the pipes open for ever: after the shell exits, wait only while output still comes.
        const rearm = () => { if (exited) { clearTimeout(idle); idle = setTimeout(resolve, IDLE_AFTER_EXIT_MS); } };
        for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output.add(chunk); rearm(); });
        child.once('error', reject);
        child.once('exit', (code, signalName) => { exited = { code, signalName }; rearm(); });
        child.once('close', () => { clearTimeout(idle); resolve(); });
      });
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      process.removeListener('exit', onExit);
      child.stdout?.destroy();
      child.stderr?.destroy();
      output.close();
    }
    const { text, details } = output.text();
    const reply = (note, isError) => ({
      content: [{ type: 'text', text: [text || (stopped ? '' : '(no output)'), note].filter(Boolean).join('\n\n') }],
      ...(details ? { details } : {}), ...(isError ? { isError } : {}),
    });
    if (stopped === 'aborted') return reply('Command aborted', true);
    if (stopped === 'timeout') return reply(`Command timed out after ${timeout} seconds`, true);
    const code = exited.code ?? 128 + (constants.signals[exited.signalName] ?? 0);
    return code === 0 ? reply() : reply(`Command exited with code ${code}`, true);
  },
};
