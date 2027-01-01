import { spawn } from 'node:child_process';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';

export const MAX_STDOUT_BYTES = 256 * 1024;
export const MAX_STDERR_BYTES = 64 * 1024;

const parameters = {
  type: 'object',
  properties: {
    args: {
      type: 'array',
      items: { type: 'string' },
      description: 'Arguments to pass to the tool command (argv after the command, no shell)',
    },
    stdin: {
      type: 'string',
      description: 'Optional standard input to pass to the tool command',
    },
  },
  required: ['args'],
  additionalProperties: false,
};

export function sanitizeToolName(name) {
  if (typeof name !== 'string' || !name.trim()) return 'tool';
  const sanitized = name.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return sanitized || 'tool';
}

export function parseToolConfigItem(item) {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    const base = basename(trimmed).replace(/\.[^/.]+$/, '');
    return {
      command: trimmed,
      name: sanitizeToolName(base),
      brief: undefined,
    };
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const command = typeof item.command === 'string' ? item.command.trim() : '';
    const name = typeof item.name === 'string' && item.name.trim()
      ? sanitizeToolName(item.name.trim())
      : sanitizeToolName(basename(command).replace(/\.[^/.]+$/, ''));
    const brief = typeof item.brief === 'string' ? item.brief : undefined;
    return { command, name, brief };
  }
  throw new TypeError('Invalid tool config item');
}

// Explicit JavaScript file paths work without shebang execution or a shell on Windows.
// The standalone program cannot run a script itself (its own path is miniplayer), so there `node` from PATH does.
export function toolSpawnSpec(command, args, standalone = typeof __BUILD_VERSION__ !== 'undefined') {
  const isPath = isAbsolute(command) || command.includes('/') || command.includes('\\');
  return isPath && ['.js', '.mjs', '.cjs'].includes(extname(command).toLowerCase())
    ? { command: standalone ? 'node' : process.execPath, args: [command, ...args] }
    : { command, args };
}

export function signalGroup(child, sig) {
  if (child.pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, sig);
    else {
      const killer = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'], { shell: false, windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => { try { child.kill(sig); } catch {} });
    }
  } catch {
    try { child.kill(sig); } catch { /* child exited */ }
  }
}

const IDLE_AFTER_EXIT_MS = 100;

export function executeExternalTool({
  command,
  args = [],
  stdin,
  cwd = process.cwd(),
  env = process.env,
  signal,
}) {
  if (signal?.aborted) {
    const error = new Error('The tool operation was aborted');
    error.name = 'AbortError';
    throw error;
  }

  const effectiveCwd = isAbsolute(cwd) ? cwd : resolve(process.cwd(), cwd);

  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    let aborted = false;
    let settled = false;
    let exited = null;
    let killTimer;
    let idleTimer;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    const onProcessExit = () => { if (child) signalGroup(child, 'SIGKILL'); };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      process.removeListener('exit', onProcessExit);
      if (killTimer) clearTimeout(killTimer);
      if (idleTimer) clearTimeout(idleTimer);
    };

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      signalGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), 250);
      killTimer.unref?.();
    };

    const finish = (exitCode, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (signal?.aborted || aborted) {
        const partial = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n');
        const err = new Error(partial ? `${partial}\n\nThe tool operation was aborted` : 'The tool operation was aborted');
        err.name = 'AbortError';
        err.stdout = stdout;
        err.stderr = stderr;
        err.truncated = stdoutTruncated || stderrTruncated;
        return rejectPromise(err);
      }

      const code = exitCode !== null && exitCode !== undefined ? exitCode : (exitSignal ? null : 0);
      resolvePromise({
        exit_code: code,
        stdout,
        stderr,
        truncated: stdoutTruncated || stderrTruncated,
      });
    };

    const rearmIdle = () => {
      if (!exited) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(exited.code, exited.signal), IDLE_AFTER_EXIT_MS);
    };

    try {
      const invocation = toolSpawnSpec(command, args);
      child = spawn(invocation.command, invocation.args, {
        shell: false,
        cwd: effectiveCwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (spawnError) {
      // Synchronous spawn error (e.g. invalid arguments or immediate ENOENT)
      cleanup();
      const result = {
        exit_code: null,
        stdout: '',
        stderr: spawnError.message,
        truncated: false,
      };
      return resolvePromise(result);
    }

    process.once('exit', onProcessExit);
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
    }

    child.stdin.on('error', () => {});
    if (stdin !== undefined && typeof stdin === 'string') {
      child.stdin.end(stdin, 'utf8');
    } else {
      child.stdin.end();
    }

    child.stdout.on('data', chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = MAX_STDOUT_BYTES - stdoutBytes;
      if (remaining <= 0) {
        stdoutTruncated = true;
        rearmIdle();
        return;
      }
      const kept = bytes.subarray(0, remaining);
      stdoutChunks.push(kept);
      stdoutBytes += kept.length;
      if (kept.length < bytes.length) stdoutTruncated = true;
      rearmIdle();
    });

    child.stderr.on('data', chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      if (remaining <= 0) {
        stderrTruncated = true;
        rearmIdle();
        return;
      }
      const kept = bytes.subarray(0, remaining);
      stderrChunks.push(kept);
      stderrBytes += kept.length;
      if (kept.length < bytes.length) stderrTruncated = true;
      rearmIdle();
    });

    child.once('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      // Spawn failure (ENOENT) is a normal tool error result, not a crash.
      const result = {
        exit_code: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: error.message,
        truncated: false,
      };
      resolvePromise(result);
    });

    child.once('exit', (code, exitSignal) => {
      exited = { code, signal: exitSignal };
      rearmIdle();
    });

    child.once('close', (exitCode, exitSignal) => {
      finish(exitCode, exitSignal);
    });
  });
}

/** One tool definition per configured command. Its result reaches the model as JSON. */
export function createExternalTools(toolsConfig) {
  if (!Array.isArray(toolsConfig)) return [];
  return toolsConfig.map(parseToolConfigItem).filter((spec) => spec.command).map((spec) => ({
    name: spec.name,
    description: spec.brief || `External tool: ${spec.command}`,
    parameters,
    snippet: spec.brief || `run \`${spec.command}\` with args`,
    guidelines: [],
    /** What the tool prints for `--list`, if it knows that option. */
    async outline({ cwd, env }) {
      try {
        const { exit_code: code, stdout } = await executeExternalTool({ command: spec.command, args: ['--list'], cwd, env, signal: AbortSignal.timeout(3000) });
        return code === 0 ? stdout.trim().split('\n').filter(Boolean).slice(0, 25).map((line) => line.slice(0, 300)).join('\n') : '';
      } catch { return ''; }
    },
    async execute({ args, stdin }, { cwd, env, signal, maxResultBytes = Infinity }) {
      const result = await executeExternalTool({ command: spec.command, args, stdin, cwd, env, signal });
      let text = JSON.stringify(result);
      if (Buffer.byteLength(text) > maxResultBytes) {
        text = `${Buffer.from(text).subarray(0, maxResultBytes).toString('utf8')}\n[Result cut to ${maxResultBytes} bytes to fit the model's context]`;
      }
      return { content: [{ type: 'text', text }], ...(result.exit_code === 0 ? {} : { isError: true }) };
    },
  }));
}
