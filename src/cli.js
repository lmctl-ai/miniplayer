import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';

import { serveAcp } from './acp.js';
import { Agent, isMockId } from './agent-loop.js';
import { blockedModelIds, displayedModelId, loadCatalog, listChatModels } from './catalog.js';
import { buildClassificationPrompt, parseClassificationOutput } from './classifier.js';
import { loadConfig } from './config.js';
import { MiniplayerError } from './errors.js';
import { generateStep, knownProviderRoutes, PROXY_KEY_ENV, PROXY_PROVIDER, PROXY_URL_ENV } from './providers.js';
import { Transcript, listSessions, sessionsDirectory } from './transcript.js';
import { resolveVersionDisplay } from './version.js';

export const WRAP_UP_PROMPT =
  "Before exiting: if this session produced durable knowledge (decisions, conventions, pitfalls, state of work), update durable-memory/ (add or edit a note file and keep durable-memory/index.md as a one-line-per-note table of contents; update AGENTS.md only if a standing instruction changed). If nothing durable, reply 'nothing to update'.";

export const HELP = `Usage:
  miniplayer [chat] [-m|--model <id>] [--session <id>] [--no-tools] [--permissions <level>] [--wrapup|--no-wrapup]
  miniplayer acp [-m|--model <id>] [--no-tools] [--permissions <level>]
  miniplayer run [-m|--model <id>] [--wrapup|--no-wrapup] [--session new|<id>] [--json] [prompt]
  miniplayer classify [-m|--model <id>] [--file <path>]
  miniplayer models [--routed] [--all] [--source openrouter|litellm] [--provider <name>] [--max-input-price <number>] [--json]
  miniplayer providers [--json]
  miniplayer sessions [--json]
  miniplayer --version
  miniplayer --help

Without a command name, a terminal starts chat; piped input is run (no tools), with -m too.
Prompts and classification input default to stdin. Without -m, use the saved model or choose from the current catalog.
A model id is always <provider>/<model>. Export the provider's key; "miniplayer providers" shows which one.
chat and acp can read, edit and write files and run commands. Permission levels: read-only, workspace, full (default).
chat, acp and run also take --system <text> or --system-file <path>, which replaces the whole system prompt.
Run "miniplayer <command> --help" for a command's options.
`;

const COMMAND_HELP = {
  chat: `Usage: miniplayer chat [options]

Interactive or scripted coding chat with built-in tools and stored sessions.

Options:
  -m, --model <id>            Model id (<provider>/<model>)
  --session <id>              Continue a stored session
  --permissions <level>       read-only, workspace, or full (default)
  --no-tools                  Disable all tools
  --system <text>             Replace the whole system prompt
  --system-file <path>        Replace the whole system prompt from a file
  --context-files             Load AGENTS.md / CLAUDE.md context files (default)
  --no-context-files          Skip context files
  --wrapup, --no-wrapup       Run or skip the wrap-up prompt on exit
  -h, --help                  Show this help
`,
  run: `Usage: miniplayer run [options] [--] [prompt]

Run one pure prompt (no tools, no context files) from arguments, --file, or stdin.

Options:
  -m, --model <id>            Model id (<provider>/<model>)
  --file <path>               Read prompt from a file
  --system <text>             Set the system prompt
  --system-file <path>        Read the system prompt from a file
  --session new|<id>          Store or continue a session
  --json                      Output {"sessionId","text"} JSON (requires --session)
  --wrapup, --no-wrapup       Run or skip the wrap-up prompt on exit
  -h, --help                  Show this help
`,
  classify: `Usage: miniplayer classify [options]

Classify text from --file or stdin into a JSON object (no tools, no context files).

Options:
  -m, --model <id>            Model id (<provider>/<model>)
  --file <path>               Read classification input from a file
  --system <text>             Replace the classification system prompt
  --system-file <path>        Read the system prompt from a file
  -h, --help                  Show this help
`,
  models: `Usage: miniplayer models [options]

List catalog chat models or routed model ids.

Options:
  --routed                    List only routed <provider>/<model> ids and key status
  --all                       Include blocked models (with --routed)
  --source openrouter|litellm Filter by catalog source
  --provider <name>           Filter by provider name
  --max-input-price <number>  Maximum input price per 1M tokens
  --json                      Output JSON
  -h, --help                  Show this help
`,
  providers: `Usage: miniplayer providers [--json] [-h|--help]

List routed providers and credential status (never key values).
`,
  sessions: `Usage: miniplayer sessions [--json] [-h|--help]

List stored sessions for the current working directory.
`,
};

const CHAT_OPTIONS = ['-m', '--model', '--session', '--permissions', '--no-tools', '--system', '--system-file', '--context-files',
  '--no-context-files', '--wrapup', '--no-wrapup'];

const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

export function formatToolTrace({ toolName, input }) {
  const args = Array.isArray(input?.args) ? input.args : [input?.command ?? input?.path].filter((value) => value !== undefined);
  const rendered = args.map((arg) => String(arg).replace(/\s+/g, ' ')).map((arg) => (arg.length > 80 ? `${arg.slice(0, 77)}...` : arg)).join(' ');
  return `[tool] ${toolName}${rendered ? ` ${rendered}` : ''}\n`;
}

export function formatUsd(amount) {
  if (amount === 0) return '$0.00';
  if (amount >= 1) return `$${amount.toFixed(2)}`;
  const fixed = amount >= 0.0001 ? amount.toFixed(4) : amount.toFixed(6);
  const trimmed = fixed.replace(/0+$/, '');
  if (trimmed.endsWith('.')) return `$${trimmed}00`;
  return `$${trimmed.split('.')[1].length === 1 ? `${trimmed}0` : trimmed}`;
}

export function formatUsageTrace({ used, size, cost }) {
  return `[context: ${used}/${size} tokens${cost === undefined ? '' : `, cost: ${formatUsd(cost)}`}]\n`;
}

function takeOption(args, index, name) {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('-')) {
    throw new MiniplayerError(`Option ${name} requires a value`);
  }
  return value;
}

function parseRunArgs(args) {
  let model;
  let wrapUp;
  let file;
  let system;
  let systemFile;
  let session;
  let json = false;
  const prompt = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      prompt.push(...args.slice(index + 1));
      break;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else if (arg === '-m' || arg === '--model') {
      model = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--file') {
      file = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--system') {
      system = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--system-file') {
      systemFile = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--session') {
      session = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--wrapup') {
      wrapUp = true;
    } else if (arg === '--no-wrapup') {
      wrapUp = false;
    } else if (arg.startsWith('-')) {
      throw new MiniplayerError(`Unknown option for run: ${arg}`);
    } else {
      prompt.push(arg);
    }
  }
  return { model, wrapUp, file, system, systemFile, session, json, prompt: prompt.join(' ') };
}

function parseChatArgs(args) {
  let model;
  let wrapUp;
  let system;
  let systemFile;
  let contextFiles;
  let session;
  let permissions;
  let tools;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else if (arg === '-m' || arg === '--model') {
      model = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--session') {
      session = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--permissions') {
      permissions = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--no-tools') {
      tools = false;
    } else if (arg === '--system') {
      system = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--system-file') {
      systemFile = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--context-files') {
      contextFiles = true;
    } else if (arg === '--no-context-files') {
      contextFiles = false;
    } else if (arg === '--wrapup') {
      wrapUp = true;
    } else if (arg === '--no-wrapup') {
      wrapUp = false;
    } else {
      throw new MiniplayerError(`Unknown option for chat: ${arg}`);
    }
  }
  return { model, wrapUp, system, systemFile, contextFiles, session, permissions, tools };
}

function parseModelsArgs(args) {
  const filters = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else if (arg === '--source') {
      filters.source = takeOption(args, index, arg);
      if (!['openrouter', 'litellm'].includes(filters.source)) {
        throw new MiniplayerError('--source must be openrouter or litellm');
      }
      index += 1;
    } else if (arg === '--provider') {
      filters.provider = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--routed') {
      filters.routed = true;
    } else if (arg === '--all') {
      filters.all = true;
    } else if (arg === '--json') {
      filters.json = true;
    } else if (arg === '--max-input-price') {
      const raw = takeOption(args, index, arg);
      filters.maxInputPrice = Number(raw);
      if (!Number.isFinite(filters.maxInputPrice) || filters.maxInputPrice < 0) {
        throw new MiniplayerError('--max-input-price must be a non-negative number');
      }
      index += 1;
    } else {
      throw new MiniplayerError(`Unknown option for models: ${arg}`);
    }
  }
  return filters;
}

function parseClassifyArgs(args) {
  let model;
  let file;
  let system;
  let systemFile;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else if (arg === '-m' || arg === '--model') {
      model = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--file') {
      file = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--system') {
      system = takeOption(args, index, arg);
      index += 1;
    } else if (arg === '--system-file') {
      systemFile = takeOption(args, index, arg);
      index += 1;
    } else {
      throw new MiniplayerError(`Unknown option for classify: ${arg}`);
    }
  }
  return { model, file, system, systemFile };
}

async function readStdin(stream) {
  let input = '';
  for await (const chunk of stream) input += chunk;
  return input;
}

function requireText(text, purpose) {
  if (!text || text.trim().length === 0) {
    throw new MiniplayerError(`${purpose} must not be empty`);
  }
  return text;
}

function formatCell(value) {
  return value === null || value === undefined ? '-' : String(value);
}

export function formatModelTable(records) {
  const rows = [['id', 'provider', 'context_total', 'input_per_1m', 'output_per_1m']];
  for (const record of records) {
    rows.push([
      displayedModelId(record),
      record.provider,
      record.context_window?.total_tokens,
      record.pricing?.input_per_1m_tokens,
      record.pricing?.output_per_1m_tokens,
    ]);
  }
  return `${rows.map((row) => row.map(formatCell).join('\t')).join('\n')}\n`;
}

async function readSystem({ system, systemFile }) {
  if (system) return system;
  if (!systemFile) return undefined;
  try {
    return await readFile(systemFile, 'utf8');
  } catch (error) {
    throw new MiniplayerError(`Unable to read system prompt file ${systemFile}: ${error.message}`);
  }
}

function openTranscript(session, runtime) {
  const cwd = process.cwd();
  if (session === undefined) return Transcript.create({ cwd });
  const directory = sessionsDirectory(runtime.env);
  return session === 'new' ? Transcript.create({ directory, cwd }) : Transcript.open({ directory, id: session, cwd });
}

/** Mock models need neither a config nor a catalog. */
async function createAgent(options, transcript, runtime, extra = {}) {
  const mock = isMockId(options.model ?? transcript.lastModel);
  return new Agent({
    runtime, transcript, selector: options.model, system: await readSystem(options),
    config: mock ? {} : (await runtime.loadConfig(undefined, runtime.env) ?? {}),
    loadRecords: mock ? async () => [] : () => runtime.loadCatalog(),
    ...extra,
  }).prepare();
}

async function wrapUp(agent, io, onEvent, signal) {
  try {
    const reply = await agent.turn(WRAP_UP_PROMPT, { onEvent, signal });
    if (reply) io.stdout.write(reply.endsWith('\n') ? reply : `${reply}\n`);
  } catch (error) {
    io.stderr.write(signal?.aborted ? 'wrap-up cancelled\n' : `wrap-up error: ${error.message}\n`);
  }
}

function withSignalAbort(work) {
  const controller = new AbortController();
  let signalExit = 0;
  const handlers = Object.entries(SIGNAL_EXIT).map(([name, code]) => {
    const handler = () => { signalExit ||= code; controller.abort(); };
    process.on(name, handler);
    return [name, handler];
  });
  return Promise.resolve(work(controller.signal, () => signalExit)).finally(() => {
    for (const [name, handler] of handlers) process.removeListener(name, handler);
  });
}

async function runCommand(args, io, runtime, preloadedPrompt) {
  const options = parseRunArgs(args);
  if (options.help) {
    io.stdout.write(COMMAND_HELP.run);
    return 0;
  }
  let rawPrompt;
  if (options.file) {
    try {
      rawPrompt = await readFile(options.file, 'utf8');
    } catch (err) {
      throw new MiniplayerError(`Unable to read prompt file ${options.file}: ${err.message}`);
    }
  } else {
    rawPrompt = options.prompt || preloadedPrompt || await readStdin(io.stdin);
  }
  const prompt = requireText(rawPrompt, 'Prompt');
  if (options.json && !options.session) throw new MiniplayerError('--json requires --session');

  const transcript = openTranscript(options.session, runtime);
  const agent = await createAgent(options, transcript, runtime, { bare: true });
  return withSignalAbort(async (signal, signalExit) => {
    const entriesBefore = transcript.entries.length;
    let text;
    try {
      text = await agent.turn(prompt, { signal });
    } catch (error) {
      if (signalExit()) {
        io.stderr.write('turn cancelled\n');
        if (options.session) io.stderr.write(`session: ${transcript.id}\n`);
        return signalExit();
      }
      if (options.session && !options.json && transcript.entries.length > entriesBefore) {
        io.stderr.write(`session: ${transcript.id}\n`);
      }
      throw error;
    }
    if (options.json) io.stdout.write(`${JSON.stringify({ sessionId: transcript.id, text })}\n`);
    // A terminal gets its prompt on a new line; a pipe or file gets the text alone, as before.
    else io.stdout.write(io.stdout.isTTY && !text.endsWith('\n') ? `${text}\n` : text);
    if (options.session && !options.json) io.stderr.write(`session: ${transcript.id}\n`);
    if (options.wrapUp) await wrapUp(agent, io, undefined, signal);
    return signalExit() || 0;
  });
}

async function chatCommand(args, io, runtime) {
  const options = parseChatArgs(args);
  if (options.help) {
    io.stdout.write(COMMAND_HELP.chat);
    return 0;
  }
  const transcript = openTranscript(options.session ?? 'new', runtime);
  const agent = await createAgent(options, transcript, runtime, {
    contextFiles: options.contextFiles, permissions: options.permissions, tools: options.tools,
  });
  const onEvent = (event) => {
    if (event.type === 'tool_call') io.stderr.write(formatToolTrace(event));
    if (event.type === 'text') io.stdout.write(event.text.endsWith('\n') ? event.text : `${event.text}\n`);
    if (event.type === 'usage') io.stderr.write(formatUsageTrace(event));
  };

  let currentController = null;
  let used = false;
  let lastTurnFailed = false;
  const hasTTYOutput = Boolean(io.stdin?.isTTY && typeof io.stdout?.on === 'function');
  const rl = createInterface({
    input: io.stdin,
    output: hasTTYOutput ? io.stdout : undefined,
    prompt: '> ',
    terminal: hasTTYOutput,
  });
  const promptUser = () => {
    if (io.stdin?.isTTY) {
      if (hasTTYOutput) rl.prompt();
      else io.stdout.write('> ');
    }
  };

  // A terminated session still stops its tools, records the turn as aborted, and reports its session id.
  let signalExit = 0;
  const onSigInt = () => {
    if (!io.stdin?.isTTY) {
      signalExit ||= SIGNAL_EXIT.SIGINT;
      currentController?.abort();
      rl.close();
    } else if (currentController) {
      currentController.abort();
    } else {
      rl.close();
    }
  };
  const interruptSource = hasTTYOutput ? rl : process;
  interruptSource.on('SIGINT', onSigInt);
  const termHandlers = ['SIGTERM', 'SIGHUP'].map((name) => {
    const handler = () => { signalExit ||= SIGNAL_EXIT[name]; currentController?.abort(); rl.close(); };
    process.on(name, handler);
    return [name, handler];
  });

  const interruptible = async (work) => {
    currentController = new AbortController();
    try {
      return { ok: true, value: await work(currentController.signal) };
    } catch (error) {
      io.stderr.write(currentController.signal.aborted ? 'turn cancelled\n' : `error: ${error.message}\n`);
      return { ok: false };
    } finally { currentController = null; }
  };

  try {
    promptUser();
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (signalExit || line === '/exit') break;
      if (line === '/help') {
        io.stdout.write(
          'Commands:\n'
          + '  /exit     Exit the session\n'
          + '  /compact  Compact conversation history\n'
          + '  /help     Show this help\n',
        );
      } else if (line === '/compact') {
        const compacted = await interruptible((signal) => agent.compactNow({ signal }));
        if (compacted.ok && compacted.value === false) io.stderr.write('nothing to compact\n');
      } else if (line) {
        used = true;
        const outcome = await interruptible((signal) => agent.turn(line, { signal, onEvent }));
        lastTurnFailed = !outcome.ok;
      }
      promptUser();
    }
  } finally {
    interruptSource.removeListener('SIGINT', onSigInt);
    for (const [name, handler] of termHandlers) process.removeListener(name, handler);
    rl.close();
  }

  if (signalExit) {
    if (used) io.stderr.write(`session: ${transcript.id}\n`);
    return signalExit;
  }
  if (used && !lastTurnFailed && (options.wrapUp ?? agent.config.wrapUp ?? agent.config.durableMemory)) {
    const wrapSignalExit = await withSignalAbort(async (signal, exitCode) => {
      await wrapUp(agent, io, (event) => { if (event.type === 'tool_call' || event.type === 'usage') onEvent(event); }, signal);
      return exitCode();
    });
    if (wrapSignalExit) {
      io.stderr.write(`session: ${transcript.id}\n`);
      return wrapSignalExit;
    }
  }
  if (used) io.stderr.write(`session: ${transcript.id}\n`);
  return !io.stdin?.isTTY && lastTurnFailed ? 1 : 0;
}

/** Whether a key env var is set right now: yes / no, or keyless. Never the value. */
function keyState(keyEnv, env) {
  if (keyEnv === null || keyEnv === undefined) return 'keyless';
  return env[keyEnv] ? 'yes' : 'no';
}

function byText(key) {
  return (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);
}

async function modelsCommand(args, io, runtime) {
  const filters = parseModelsArgs(args);
  if (filters.help) {
    io.stdout.write(COMMAND_HELP.models);
    return 0;
  }
  const records = await runtime.loadCatalog();
  if (filters.routed) {
    const hidden = filters.all ? null : blockedModelIds(records);
    const routes = records
      .filter((record) => record.miniplayer?.id && record.mode === 'chat' && !hidden?.has(record.miniplayer.id))
      .map((record) => ({ ...record.miniplayer, key_set: keyState(record.miniplayer.key_env, runtime.env) }))
      .filter((route) => !filters.provider || route.provider === filters.provider)
      .sort(byText('id'));
    if (filters.json) {
      io.stdout.write(`${JSON.stringify(routes)}\n`);
    } else {
      const lines = ['id\tprovider\tkey_set', ...routes.map((r) => `${r.id}\t${r.provider}\t${r.key_set}`)];
      io.stdout.write(`${lines.join('\n')}\n`);
    }
    return 0;
  }
  const models = listChatModels(records, filters);
  if (filters.json) {
    io.stdout.write(`${JSON.stringify(models.map((record) => ({
      id: displayedModelId(record),
      provider: record.provider,
      context_total: record.context_window?.total_tokens ?? null,
      input_per_1m: record.pricing?.input_per_1m_tokens ?? null,
      output_per_1m: record.pricing?.output_per_1m_tokens ?? null,
    })))}\n`);
    return 0;
  }
  io.stdout.write(formatModelTable(models));
  return 0;
}

async function providersCommand(args, io, runtime) {
  let json = false;
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      io.stdout.write(COMMAND_HELP.providers);
      return 0;
    }
    if (arg === '--json') json = true;
    else throw new MiniplayerError(`Unknown option for providers: ${arg}`);
  }
  const [records, config = {}] = await Promise.all([
    runtime.loadCatalog(),
    runtime.loadConfig(undefined, runtime.env),
  ]);
  const providers = [...knownProviderRoutes(records).values()]
    .map((route) => ({ ...route, key_set: keyState(route.key_env, runtime.env) }));
  const proxyConfig = config?.provider?.[PROXY_PROVIDER] ?? {};
  const isSet = (value) => typeof value === 'string' && value.length > 0;
  const urlSet = isSet(runtime.env[PROXY_URL_ENV]) || isSet(proxyConfig.baseURL) ? 'yes' : 'no';
  const keySet = isSet(runtime.env[PROXY_KEY_ENV]) || isSet(proxyConfig.apiKey) ? 'yes' : 'no';
  const showProxy = urlSet === 'yes' || keySet === 'yes';
  if (showProxy) {
    providers.push({
      provider: PROXY_PROVIDER, sdk: null, base_url: null,
      key_env: PROXY_KEY_ENV, key_set: keySet, url_env: PROXY_URL_ENV, url_set: urlSet,
    });
  }
  providers.sort(byText('provider'));
  if (json) {
    io.stdout.write(`${JSON.stringify(providers)}\n`);
    return 0;
  }
  const columns = ['provider', 'sdk', 'base_url', 'key_env', 'key_set'];
  if (showProxy) columns.push('url_env', 'url_set');
  const lines = [columns.join('\t'), ...providers.map((p) => columns.map((column) => formatCell(p[column])).join('\t'))];
  io.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function sessionsCommand(args, io, runtime) {
  let json = false;
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      io.stdout.write(COMMAND_HELP.sessions);
      return 0;
    }
    if (arg === '--json') json = true;
    else throw new MiniplayerError(`Unknown option for sessions: ${arg}`);
  }
  const sessions = listSessions({ directory: sessionsDirectory(runtime.env), cwd: process.cwd() });
  if (json) io.stdout.write(`${JSON.stringify(sessions)}\n`);
  else {
    const rows = sessions.map((s) => [s.id, s.time, s.model, s.messages, s.firstMessage.replace(/\s+/g, ' ').slice(0, 80)].map(formatCell).join('\t'));
    io.stdout.write(`${['id\ttime\tmodel\tmessages\tfirst_message', ...rows].join('\n')}\n`);
  }
  return 0;
}

async function classifyCommand(args, io, runtime) {
  const options = parseClassifyArgs(args);
  if (options.help) {
    io.stdout.write(COMMAND_HELP.classify);
    return 0;
  }
  let responseText;
  if (options.file) {
    try {
      responseText = await readFile(options.file, 'utf8');
    } catch (error) {
      throw new MiniplayerError(`Unable to read classification input ${options.file}: ${error.message}`);
    }
  } else {
    responseText = await readStdin(io.stdin);
  }
  requireText(responseText, 'Classification input');
  const agent = await createAgent(options, openTranscript(undefined, runtime), runtime, { bare: true });
  return withSignalAbort(async (signal, signalExit) => {
    let raw;
    try {
      raw = await agent.turn(buildClassificationPrompt(responseText), { signal });
    } catch (error) {
      if (signalExit()) {
        io.stderr.write('turn cancelled\n');
        return signalExit();
      }
      throw error;
    }
    const classification = parseClassificationOutput(raw);
    io.stdout.write(`${JSON.stringify(classification)}\n`);
    return 0;
  });
}

export async function execute(args, io, dependencies = {}) {
  const env = dependencies.env ?? process.env;
  const runtime = {
    loadConfig: dependencies.loadConfig ?? loadConfig,
    loadCatalog: dependencies.loadCatalog ?? ((opts) => loadCatalog({ env, ...opts })),
    generate: dependencies.generate ?? generateStep,
    fetch: dependencies.fetch,
    info: (message) => io.stderr.write(`${message}\n`),
    env,
    debug: env.MINIPLAYER_DEBUG
      ? (message) => io.stderr.write(`debug: ${message}\n`)
      : undefined,
    warn: (message) => io.stderr.write(`warning: ${message}\n`),
  };

  if (args.length === 0) {
    if (io.stdin?.isTTY) {
      return chatCommand([], io, runtime);
    }
    const input = await readStdin(io.stdin);
    if (!input.trim()) {
      io.stderr.write(HELP);
      return 1;
    }
    return runCommand([], io, runtime, input);
  }

  if (args[0] === '--help' || args[0] === '-h') {
    io.stdout.write(HELP);
    return 0;
  }

  if (args[0] === '--version' || args[0] === '-v' || args[0] === '-V' || args[0] === 'version') {
    io.stdout.write(`miniplayer ${resolveVersionDisplay()}\n`);
    return 0;
  }

  // Options without a command name: chat on a terminal, the tool-free run when input is piped.
  if (CHAT_OPTIONS.includes(args[0])) {
    return io.stdin?.isTTY ? chatCommand(args, io, runtime) : runCommand(args, io, runtime);
  }

  const [command, ...commandArgs] = args;
  if (command === 'chat') return chatCommand(commandArgs, io, runtime);
  if (command === 'acp') return serveAcp(commandArgs, io, runtime);
  if (command === 'run') return runCommand(commandArgs, io, runtime);
  if (command === 'models') return modelsCommand(commandArgs, io, runtime);
  if (command === 'providers') return providersCommand(commandArgs, io, runtime);
  if (command === 'sessions') return sessionsCommand(commandArgs, io, runtime);
  if (command === 'classify') return classifyCommand(commandArgs, io, runtime);
  throw new MiniplayerError(`Unknown command: ${command}`);
}
