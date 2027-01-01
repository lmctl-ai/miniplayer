import { createInterface } from 'node:readline';
import { isAbsolute, resolve } from 'node:path';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import { Agent, isMockId } from './agent-loop.js';
import { BlockedModelError } from './selector.js';
import { Transcript, contentText, sessionsDirectory } from './transcript.js';
import { readPackageVersion } from './version.js';

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = message => new RpcError(-32602, message);
const TOOL_KINDS = { read: 'read', edit: 'edit', write: 'edit' };

function promptText(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) throw invalid('prompt must be a nonempty content array');
  const text = blocks.map(block => {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text;
    if (block?.type === 'resource_link' && typeof block.uri === 'string') {
      return `[Resource${typeof block.name === 'string' ? `: ${block.name}` : ''}] ${block.uri}`;
    }
    throw invalid('miniplayer supports text and resource_link content only');
  }).join('\n');
  if (!text.trim()) throw invalid('prompt must not be empty');
  return text;
}

function sessionContext(params) {
  if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd)) throw invalid('cwd must be an absolute directory path');
  const cwd = resolve(params.cwd);
  if (!statSync(cwd).isDirectory()) throw invalid('cwd must be a directory');
  if (!Array.isArray(params.mcpServers)) throw invalid('mcpServers must be an array');
  if (params.mcpServers.length) throw invalid('miniplayer does not support MCP servers');
  return cwd;
}

export class AcpAgent {
  constructor({ runtime, model, send, system, systemFile, contextFiles, permissions, tools }) {
    Object.assign(this, { runtime, model, send, system, systemFile, contextFiles, permissions, tools });
    this.directory = sessionsDirectory(runtime.env);
    this.initialized = false;
    this.loaded = new Map();
    this.active = new Map();
  }
  update(sessionId, update) { this.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }); }
  text(sessionId, role, text) {
    this.update(sessionId, { sessionUpdate: role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text } });
  }
  toolCall(sessionId, { toolCallId, toolName, input }) {
    this.update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: toolName, kind: TOOL_KINDS[toolName] ?? 'execute', status: 'in_progress', rawInput: input });
  }
  toolResult(sessionId, { toolCallId, status, text }) {
    this.update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status, content: [{ type: 'content', content: { type: 'text', text } }] });
  }
  usage(sessionId, { used, size, cost }) {
    this.update(sessionId, {
      sessionUpdate: 'usage_update',
      used,
      size,
      ...(cost === undefined ? {} : { cost: { amount: cost, currency: 'USD' } }),
    });
  }
  /** Share in-flight catalog loads; each agent refreshes at the catalog TTL. */
  records() {
    this.catalog ??= this.runtime.loadCatalog().finally(() => { this.catalog = null; });
    return this.catalog;
  }
  async open(transcript) {
    const mock = isMockId(this.model ?? transcript.lastModel);
    let { system } = this;
    try {
      if (!system && this.systemFile) system = await readFile(this.systemFile, 'utf8');
    } catch (error) { throw invalid(`Unable to read system prompt file ${this.systemFile}: ${error.message}`); }
    try {
      const agent = await new Agent({
        runtime: this.runtime, transcript, selector: this.model, system, timeoutMs: 0,
        config: mock ? {} : (await this.runtime.loadConfig(undefined, this.runtime.env) ?? {}),
        loadRecords: mock ? async () => [] : () => this.records(),
        contextFiles: this.contextFiles, permissions: this.permissions, tools: this.tools,
        onModelNotice: text => this.update(transcript.id, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }),
      }).prepare();
      this.loaded.set(transcript.id, agent);
    } catch (error) { throw invalid(error.message); }
    return { sessionId: transcript.id };
  }
  replay(transcript) {
    const unanswered = new Set();
    for (const { message } of transcript.activePath()) {
      if (message?.role === 'user') this.text(transcript.id, 'user', contentText(message.content));
      if (message?.role === 'toolResult') {
        unanswered.delete(message.toolCallId);
        this.toolResult(transcript.id, { toolCallId: message.toolCallId, status: message.isError ? 'failed' : 'completed', text: contentText(message.content) });
      }
      if (message?.role !== 'assistant') continue;
      const text = contentText(message.content);
      if (text) this.text(transcript.id, 'assistant', text);
      for (const block of message.content) {
        if (block.type !== 'toolCall') continue;
        unanswered.add(block.id);
        this.toolCall(transcript.id, { toolCallId: block.id, toolName: block.name, input: block.arguments });
      }
    }
    for (const toolCallId of unanswered) this.toolResult(transcript.id, { toolCallId, status: 'failed', text: 'No result provided' });
  }
  async handle(method, params = {}) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw invalid('params must be an object');
    if (method === 'initialize') {
      if (this.initialized) throw invalid('connection is already initialized');
      if (!Number.isInteger(params.protocolVersion) || params.protocolVersion < 1) throw invalid('protocolVersion must be a positive integer');
      this.initialized = true;
      return { protocolVersion: 1, agentInfo: { name: 'miniplayer', version: readPackageVersion() },
        agentCapabilities: { loadSession: true, promptCapabilities: {}, sessionCapabilities: { resume: {} } }, authMethods: [] };
    }
    if (!this.initialized) throw new RpcError(-32000, 'initialize is required');
    if (method === 'notifications/initialized' || method === 'initialized') return;
    if (method === 'session/cancel') {
      this.active.get(params.sessionId)?.abort();
      return;
    }
    if (method === 'session/new') return this.open(Transcript.create({ directory: this.directory, cwd: sessionContext(params) }));
    if (method === 'session/load' || method === 'session/resume') {
      const cwd = sessionContext(params);
      let transcript;
      try { transcript = Transcript.open({ directory: this.directory, id: params.sessionId, cwd }); } catch (error) { throw invalid(error.message); }
      if (this.active.has(transcript.id)) throw new RpcError(-32000, 'session has an active prompt');
      const opened = await this.open(transcript);
      if (method === 'session/load') {
        this.replay(transcript);
        const summary = await this.loaded.get(transcript.id)?.currentUsage();
        if (summary) this.usage(transcript.id, summary);
      }
      return opened;
    }
    if (method === 'session/prompt') return this.prompt(params);
    throw new RpcError(-32601, `Method not found: ${method}`);
  }
  async prompt({ sessionId, prompt }) {
    const text = promptText(prompt);
    const agent = this.loaded.get(sessionId);
    if (!agent) throw invalid('session must be created or loaded on this connection before prompting');
    if (this.active.has(sessionId)) throw new RpcError(-32000, 'session has an active prompt');
    const controller = new AbortController();
    this.active.set(sessionId, controller);
    try {
      let spoke = false; // the client joins the texts of a turn, so those of later steps start a new paragraph
      await agent.turn(text, { signal: controller.signal, onEvent: event => {
        if (event.type === 'text') { this.text(sessionId, 'assistant', `${spoke ? '\n\n' : ''}${event.text}`); spoke = true; }
        if (event.type === 'tool_call') this.toolCall(sessionId, event);
        if (event.type === 'tool_result') this.toolResult(sessionId, event);
        if (event.type === 'usage') this.usage(sessionId, event);
      } });
      return { stopReason: 'end_turn' };
    } catch (error) {
      if (controller.signal.aborted) return { stopReason: 'cancelled' };
      if (error instanceof BlockedModelError) this.runtime.warn?.(error.message);
      throw error;
    } finally { this.active.delete(sessionId); }
  }
  close() { for (const controller of this.active.values()) controller.abort(); }
}

export const ACP_HELP = `Usage: miniplayer acp [options]

Serve Agent Client Protocol (ACP) JSON-RPC over stdin/stdout.

Options:
  -m, --model <id>            Model id (<provider>/<model>)
  --permissions <level>       read-only, workspace, or full (default)
  --no-tools                  Disable all tools
  --system <text>             Replace the whole system prompt
  --system-file <path>        Replace the whole system prompt from a file
  --context-files             Load AGENTS.md / CLAUDE.md context files (default)
  --no-context-files          Skip context files
  -h, --help                  Show this help
`;

export async function serveAcp(args, io, runtime) {
  let model;
  let system;
  let systemFile;
  let contextFiles;
  let permissions;
  let tools;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      io.stdout.write(ACP_HELP);
      return 0;
    }
    const value = () => {
      if (!args[i + 1] || args[i + 1].startsWith('-')) throw new Error(`Option ${arg} requires a value`);
      return args[++i];
    };
    if (['-m', '--model'].includes(arg)) model = value();
    else if (arg === '--system') system = value();
    else if (arg === '--system-file') systemFile = value();
    else if (arg === '--permissions') permissions = value();
    else if (arg === '--no-tools') tools = false;
    else if (arg === '--context-files') contextFiles = true;
    else if (arg === '--no-context-files') contextFiles = false;
    else throw new Error('Usage: miniplayer acp [-m|--model <id>] [options]');
  }
  const send = message => io.stdout.write(JSON.stringify(message) + '\n');
  const agent = new AcpAgent({
    runtime,
    model,
    send,
    system,
    systemFile,
    contextFiles,
    permissions,
    tools,
  });
  const pending = new Set();
  const ids = new Set();
  const input = createInterface({ input: io.stdin, crlfDelay: Infinity });
  const stop = () => { agent.close(); input.close(); io.stdin.pause?.(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const errorResponse = (id, error) => send({ jsonrpc: '2.0', id, error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message ?? String(error), ...(error.data ? { data: error.data } : {}) } });
  try {
    for await (const line of input) {
      let message;
      try { message = JSON.parse(line); }
      catch { errorResponse(null, new RpcError(-32700, 'Parse error')); continue; }
      if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string'
        || (message.id !== undefined && typeof message.id !== 'string' && !Number.isInteger(message.id))) {
        errorResponse(null, new RpcError(-32600, 'Invalid request')); continue;
      }
      const hasId = message.id !== undefined;
      if (!hasId && !['session/cancel', 'initialized', 'notifications/initialized'].includes(message.method)) {
        runtime.debug?.(`Ignoring request-only method without ID: ${message.method}`);
        continue;
      }
      if (hasId && ids.has(message.id)) { errorResponse(message.id, invalid('request ID is already in flight')); continue; }
      if (hasId) ids.add(message.id);
      const task = agent.handle(message.method, message.params).then(
        result => { if (hasId) send({ jsonrpc: '2.0', id: message.id, result: result ?? {} }); },
        error => { if (hasId) errorResponse(message.id, error); else runtime.debug?.(error.message); },
      ).finally(() => { pending.delete(task); if (hasId) ids.delete(message.id); });
      pending.add(task);
    }
  } finally {
    agent.close();
    await Promise.allSettled([...pending]);
    input.close();
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
  return 0;
}
