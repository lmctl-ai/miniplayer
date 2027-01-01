import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { signalGroup } from '../src/external-tools.js';

export const bin = fileURLToPath(new URL('../bin/miniplayer.js', import.meta.url));
export const catalog = fileURLToPath(new URL('./fixtures/catalog.json', import.meta.url));
export const faketool = fileURLToPath(new URL('./fixtures/faketool.js', import.meta.url));

// Shared test data: catalog records with routes, as lmprice publishes them.
const ROUTES = {
  ollama: { sdk: 'openai-compatible', base_url: 'http://localhost:11434/v1', key_env: null },
  deepseek: { sdk: 'openai-compatible', base_url: 'https://api.deepseek.com', key_env: 'DEEPSEEK_API_KEY' },
  openrouter: { sdk: 'openai-compatible', base_url: 'https://openrouter.ai/api/v1', key_env: 'OPENROUTER_API_KEY' },
  moonshot: { sdk: 'openai-compatible', base_url: 'https://api.moonshot.ai/v1', key_env: 'MOONSHOT_API_KEY' },
  openai: { sdk: 'openai', base_url: null, key_env: 'OPENAI_API_KEY' },
  anthropic: { sdk: 'anthropic', base_url: null, key_env: 'ANTHROPIC_API_KEY' },
  gemini: { sdk: 'google', base_url: null, key_env: 'GOOGLE_GENERATIVE_AI_API_KEY' },
};

/** A routed catalog record for a full `provider/model` id. */
export function routed(id, extra = {}) {
  const provider = id.slice(0, id.indexOf('/'));
  const model = id.slice(provider.length + 1);
  return {
    record_id: `litellm:${id}`, source: provider === 'openrouter' ? 'openrouter' : 'litellm', provider, mode: 'chat',
    vendor_model_id: model, source_model_id: id, miniplayer: { id, provider, model, ...ROUTES[provider] }, ...extra,
  };
}

export const marked = record => ({ ...record, miniplayer: { ...record.miniplayer, default: true } });

/** Every session file under a MINIPLAYER_HOME, parsed: [{ path, header, entries, messages }]. */
export function readSessions(home) {
  return readdirSync(join(home, 'sessions'), { recursive: true }).filter((name) => name.endsWith('.jsonl')).sort().map((name) => {
    const path = join(home, 'sessions', name);
    const [header, ...entries] = readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    return { path, header, entries, messages: entries.filter((entry) => entry.type === 'message').map((entry) => entry.message) };
  });
}

// Windows won't remove a child process's working directory. Clean up dependent
// fixtures first, and still run every cleanup when one of them fails.
const cleanupStacks = new WeakMap();
function defer(t, cleanup) {
  let stack = cleanupStacks.get(t);
  if (!stack) {
    cleanupStacks.set(t, stack = []);
    t.after(async () => {
      const errors = [];
      for (const dispose of stack.reverse()) {
        try { await dispose(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '));
    });
  }
  stack.push(cleanup);
}

export function spawnTestChild(t, args, options = {}) {
  const child = spawn(process.execPath, args, { ...options, detached: process.platform !== 'win32' });
  child.stdin?.on('error', () => {}); // the child may exit before the last write
  const closed = once(child, 'close').then(([code]) => code);
  closed.catch(() => {}); // the caller or teardown observes a failed spawn
  let closing;
  const close = () => closing ??= (async () => {
    if (child.exitCode !== null || child.signalCode !== null) return closed;
    child.stdin?.end(); // clean EOF is the normal ACP/REPL shutdown on every OS
    const fallback = setTimeout(() => signalGroup(child, 'SIGKILL'), 2000);
    try { return await closed; } finally { clearTimeout(fallback); }
  })();
  defer(t, close);
  return { child, close };
}

export function tempDir(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'miniplayer-test-')));
  defer(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

export function memoryIo(input = '', { isTTY = false } = {}) {
  const out = { stdout: '', stderr: '' };
  const stdin = Readable.from([input]);
  stdin.isTTY = isTTY;
  return { stdin, stdout: { write: (chunk) => { out.stdout += chunk; } }, stderr: { write: (chunk) => { out.stderr += chunk; } }, output: () => out };
}

/** One tool call in the shape the AI SDK reports it. */
export const toolCall = (toolName, input, toolCallId = 'c1') => ({ toolCallId, toolName, input });

/** Format an OpenAI-compatible chat completion reply as an SSE stream. */
export function openaiSse({
  id = 'response-1', model = 'native-model', content, toolCalls,
  usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
} = {}) {
  const base = { id, object: 'chat.completion.chunk', created: 1, model };
  const delta = toolCalls
    ? {
      role: 'assistant',
      tool_calls: toolCalls.map(([name, args], i) => ({
        index: i, id: `call-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    }
    : { role: 'assistant', content: content ?? '' };
  const finishReason = toolCalls ? 'tool_calls' : 'stop';
  return [
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}`,
    'data: [DONE]',
  ].join('\n\n') + '\n\n';
}

/**
 * An OpenAI-compatible streaming server. `reply(request, n)` returns the answer text, or `{ tool_calls: [[name, args], ...] }`.
 * Resolves to `{ requests, env }`; `env` points the ollama provider and the fixture catalog at it.
 */
export async function modelServer(t, reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const answer = await reply(request, requests.length);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(openaiSse({
      id: `response-${requests.length}`,
      model: 'native-model',
      ...(typeof answer === 'string' ? { content: answer } : { toolCalls: answer.tool_calls }),
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  defer(t, () => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return { requests, env: { ...process.env, MINIPLAYER_CATALOG: catalog, OLLAMA_HOST: `http://127.0.0.1:${server.address().port}` } };
}

/** `miniplayer acp` as a child process with a small JSON-RPC client. */
export function acpClient(t, { env, cwd, args = ['-m', 'ollama/qwen2.5:14b'] }) {
  const { child, close } = spawnTestChild(t, [bin, 'acp', ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const updates = [];
  let nextId = 0;
  let stderr = '';
  let failed;
  function fail(error) {
    failed ??= error;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(failed);
    }
    pending.clear();
  }
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', fail);
  child.on('close', (code) => fail(new Error(`ACP exited ${code}: ${stderr}`)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const message = JSON.parse(line);
      if (message.method) { updates.push(message.params.update); return; }
      const call = pending.get(message.id);
      if (!call) return; // a late reply after a request has timed out
      pending.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
    } catch (error) { fail(error); }
  });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (failed) { reject(failed); return; }
    const id = ++nextId;
    const timer = setTimeout(() => fail(new Error(`ACP request ${method} timed out: ${stderr}`)), 10000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, error => { if (error) fail(error); });
  });
  const prompt = (sessionId, text) => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  return { child, close, updates, request, prompt };
}
