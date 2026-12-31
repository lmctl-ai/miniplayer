import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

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

export function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'miniplayer-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

/**
 * An OpenAI-compatible server. `reply(request, n)` returns the answer text, or `{ tool_calls: [[name, args], ...] }`.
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
    const message = typeof answer === 'string' ? { role: 'assistant', content: answer } : {
      role: 'assistant', content: null,
      tool_calls: answer.tool_calls.map(([name, args], i) => ({ id: `call-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })),
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: `response-${requests.length}`, object: 'chat.completion', created: 1, model: 'native-model',
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return { requests, env: { ...process.env, MINIPLAYER_CATALOG: catalog, OLLAMA_HOST: `http://127.0.0.1:${server.address().port}` } };
}

/** `miniplayer acp` as a child process with a small JSON-RPC client. */
export function acpClient(t, { env, cwd, args = ['-m', 'ollama/qwen2.5:14b'] }) {
  const child = spawn(process.execPath, [bin, 'acp', ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const updates = [];
  let nextId = 0;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method) { updates.push(message.params.update); return; }
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const exited = once(child, 'exit').then(([code]) => {
    for (const { reject } of pending.values()) reject(new Error(`ACP exited ${code}: ${stderr}`));
  });
  t.after(() => { child.kill('SIGTERM'); return exited; });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params })}\n`);
  });
  const prompt = (sessionId, text) => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  return { child, updates, request, prompt };
}
