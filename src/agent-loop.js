// One conversation: every command that talks to a model goes through Agent.turn(). It makes one model step at a
// time, writes each message to the transcript before acting on it, and is the only place that runs tools.
import { NOTES_PROMPT, NOTES_SYSTEM_PROMPT, compactionLimits, contextTokens, contextWindow, conversation, findCut, summarize } from './compaction.js';
import { configPath } from './config.js';
import { loadContextFiles, loadMemoryIndex, promptSections } from './context.js';
import { MiniplayerError } from './errors.js';
import { assistantMessage, contextEntries, currentSystem, failedAssistantMessage, modelRef, systemPatch, toModelMessages } from './messages.js';
import { writeSessionNotes } from './notes.js';
import { createPolicy } from './permissions.js';
import { isMockRecord } from './mock.js';
import { createExecutionPlan, generateFromSelection } from './pool.js';
import { generateStep } from './providers.js';
import { createRedactor } from './redact.js';
import { blockedSelection } from './selector.js';
import { createTools, toolArguments } from './tools/index.js';
import { resolveToolPath } from './tools/paths.js';
import { MAX_BYTES } from './tools/truncate.js';
import { contentText, sessionsDirectory } from './transcript.js';

export const DEFAULT_MAX_STEPS = 100;
export const isMockId = (id) => typeof id === 'string' && id.startsWith('mock/');

export class Agent {
  /**
   * `system` replaces the whole prompt. `tools: false` means none are declared and tool history is sent as text.
   * `loadRecords` is called once, at the first turn.
   */
  constructor({ runtime, config = {}, loadRecords, transcript, selector, system, bare = false, tools = !bare, permissions, contextFiles, timeoutMs, onModelNotice }) {
    Object.assign(this, { runtime, config, loadRecords, transcript, selector, system, bare, permissions, contextFiles, timeoutMs, onModelNotice });
    this.cwd = transcript.cwd;
    this.tools = tools ? createTools(config) : [];
    this.warned = new Set();
  }

  /** Validates the permission settings, so a mistake in them stops the session before it starts. */
  async prepare() {
    this.policy ??= await createPolicy({
      permissions: this.config.permissions, level: this.permissions, cwd: this.cwd,
      protectedPaths: [configPath(this.runtime.env), sessionsDirectory(this.runtime.env)],
    });
    return this;
  }

  /** One user message and everything up to the model's final answer, which is returned. */
  async turn(text, { signal, onEvent = () => {} } = {}) {
    await this.prepare();
    await this.loadCatalog();
    signal?.throwIfAborted();
    const release = await this.transcript.lock();
    try {
      return await this.runTurn(text, signal, onEvent);
    } finally { release(); }
  }

  async loadCatalog() {
    this.records ??= await this.loadRecords();
    this.redact ??= createRedactor({ records: this.records, config: this.config, env: this.runtime.env });
  }

  async runTurn(text, signal, onEvent) {
    const plan = this.plan();
    // Without a usable model this throws the reason, before anything is written.
    if (plan.candidates.length === 0) await this.select(plan);
    let { record } = plan.candidates[0];
    await this.loadContext();
    this.syncSystem(record);
    this.transcript.appendMessage({ role: 'user', content: [{ type: 'text', text }] });
    this.compactionFailed = false;
    const maxSteps = this.config.maxSteps ?? DEFAULT_MAX_STEPS;
    for (let step = 0; step < maxSteps; step += 1) {
      await this.compactIfNeeded(record, plan, signal);
      const startedAt = Date.now();
      let result;
      const request = (input) => { record = input.record; return this.request(record, text, signal); };
      try {
        // Another pool model may take over only while nothing of this turn has happened yet.
        result = step === 0 ? await this.select(plan, request, signal) : await request({ record });
        signal?.throwIfAborted();
      } catch (error) {
        const message = this.redact(String(error?.message ?? error));
        const aborted = Boolean(signal?.aborted);
        this.transcript.appendMessage(failedAssistantMessage(record, { aborted, message: aborted ? 'Request was aborted' : message }));
        throw this.redactError(error, message);
      }
      const { provider, model, id } = modelRef(record);
      if (this.transcript.lastModel !== id) this.transcript.append('model_change', { provider, modelId: model });
      this.syncSystem(record);
      const reply = this.uniqueCallIds(assistantMessage(result, record, startedAt));
      this.transcript.appendMessage(reply);
      const answer = contentText(reply.content);
      if (answer) onEvent({ type: 'text', text: answer });
      const calls = reply.content.filter((block) => block.type === 'toolCall');
      if (calls.length === 0) return answer;
      for (const call of calls) await this.runCall(call, reply.stopReason, record, signal, onEvent);
      signal?.throwIfAborted();
    }
    throw new MiniplayerError(`Tool-call step limit (${maxSteps}) reached before the model produced a final answer`);
  }

  redactError(error, message) {
    if (!(error instanceof Error)) return new Error(message);
    try {
      error.message = message;
      if (error.data !== undefined) error.data = this.redact(error.data);
      return error;
    } catch { return new Error(message); } // a read-only message, as on a DOMException
  }

  // ---- model selection --------------------------------------------------------------------------

  /** -m, else the model this session last used (with the rest of its pool behind it), else the configured selection. */
  plan() {
    const options = { config: this.config, records: this.records, env: this.runtime.env, random: this.runtime.random, redact: this.redact };
    const last = this.transcript.lastModel;
    if (this.selector !== undefined || last === undefined) return createExecutionPlan({ ...options, explicitSelector: this.selector });
    const sessionSelection = { ...options, explicitSelector: last, explicitSource: `session "${this.transcript.id}"` };
    if (blockedSelection(this.records, last)) return createExecutionPlan(sessionSelection);
    const plan = createExecutionPlan(options);
    const isLast = ({ resolvedSelector }) => resolvedSelector === last;
    if (!plan.pool || !plan.candidates.some(isLast)) return createExecutionPlan(sessionSelection);
    return { ...plan, candidates: [...plan.candidates.filter(isLast), ...plan.candidates.filter((candidate) => !isLast(candidate))] };
  }

  modelNotice(notice, selector) {
    const key = `blocked:${selector}`;
    if (!notice || this.warned.has(key)) return;
    this.warned.add(key);
    const message = this.redact(notice);
    this.runtime.warn?.(message);
    this.onModelNotice?.(message);
  }

  select(plan, generate, signal) {
    for (const candidate of plan.candidates) this.modelNotice(candidate.notice, candidate.resolvedSelector);
    for (const skipped of plan.skipped) {
      if (skipped.blocked && plan.candidates.length) this.modelNotice(skipped.reason, skipped.selector);
      else this.modelNotice(skipped.notice, skipped.resolvedSelector);
    }
    return generateFromSelection({ plan, generate, signal, debug: this.runtime.debug, warn: this.runtime.warn });
  }

  // ---- requests ---------------------------------------------------------------------------------

  items() { return contextEntries(this.transcript.activePath()); }

  toolsFor(record) {
    const tools = this.tools.filter((tool) => this.policy.allowed(tool.name));
    if (tools.length === 0 || record.capabilities?.supports_function_calling !== false) return tools;
    const { id } = modelRef(record);
    if (!this.warned.has(id)) this.runtime.warn?.(`Model ${id} does not support tool calling; running without tools.`);
    this.warned.add(id);
    return [];
  }

  /** Read the files the prompt is made of. Done at the start of every turn, so edits to them are picked up. */
  async loadContext() {
    if (this.bare || this.system !== undefined) return;
    const options = { cwd: this.cwd, env: this.runtime.env, warn: this.runtime.warn, mayRead: this.policy.reachable };
    this.files = this.contextFiles ?? this.config.contextFiles ?? true
      ? [...await loadContextFiles(options), ...(this.config.durableMemory ? await loadMemoryIndex(options) : [])] : [];
    this.outlines ??= Object.fromEntries(await Promise.all(this.tools.filter((tool) => tool.outline && this.policy.allowed(tool.name))
      .map(async (tool) => [tool.name, await tool.outline(options)])).then((list) => list.filter(([, outline]) => outline)));
  }

  /** What this model is told: the prompt sections, the declared tools, and the prompt as one text. */
  systemFor(record) {
    const tools = this.toolsFor(record);
    const sections = this.bare || this.system !== undefined
      ? (this.system ? { preamble: this.system } : {})
      : promptSections({ cwd: this.cwd, tools, record, files: this.files, outlines: this.outlines });
    return {
      sections, tools: tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
      text: Object.values(sections).join('\n\n'),
    };
  }

  /** Write down what changed about the prompt and tools since they were last written. */
  syncSystem(record) {
    const patch = systemPatch(currentSystem(this.transcript.activePath()), this.systemFor(record));
    if (patch) this.transcript.appendMessage(patch);
  }

  generate(options) {
    const generate = isMockRecord(options.record) ? generateStep : this.runtime.generate;
    return generate({ config: this.config, env: this.runtime.env, timeoutMs: this.timeoutMs, ...options });
  }

  request(record, prompt, signal) {
    const { text, tools } = this.systemFor(record);
    return this.generate({
      record, prompt, tools, signal,
      ...(text ? { system: text } : {}),
      messages: toModelMessages(this.items().map((item) => item.message), { record, tools: tools.length > 0 }),
    });
  }

  // ---- tools ------------------------------------------------------------------------------------

  /** Some providers number their calls from zero in every reply; a session needs each id once. */
  uniqueCallIds(message) {
    const seen = new Set(this.transcript.activePath().flatMap((entry) => (entry.message?.role === 'toolResult' ? [entry.message.toolCallId] : [])));
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue;
      const native = block.id;
      for (let n = 2; seen.has(block.id); n += 1) block.id = `${native}_${n}`;
      seen.add(block.id);
    }
    return message;
  }

  async runCall(call, stopReason, record, signal, onEvent) {
    const event = { toolCallId: call.id, toolName: call.name, input: call.arguments };
    onEvent({ type: 'tool_call', ...event });
    const startedAt = Date.now();
    let result;
    try {
      if (signal?.aborted) throw new Error('Operation aborted');
      if (stopReason === 'length') {
        throw new Error(`Tool call "${call.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`);
      }
      result = await this.execute(call, record, signal);
    } catch (error) {
      result = { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
    const { content, details, isError = false } = this.redact(result);
    this.transcript.appendMessage({
      role: 'toolResult', toolCallId: call.id, toolName: call.name, content, ...(details ? { details } : {}), isError, durationMs: Date.now() - startedAt,
    });
    onEvent({ type: 'tool_result', ...event, status: isError ? 'failed' : 'completed', text: contentText(content) });
  }

  async execute(call, record, signal) {
    const tool = this.tools.find(({ name }) => name === call.name);
    if (!tool) throw new Error(`Tool ${call.name} not found`);
    if (!this.policy.allowed(tool.name)) this.policy.check(tool.name);
    if (!this.toolsFor(record).includes(tool)) throw new Error(`Tool ${call.name} was not offered to this model`);
    const args = toolArguments(tool, call);
    // The tool opens exactly the path that was checked.
    const path = tool.parameters.properties.path ? await resolveToolPath(args.path, this.cwd) : undefined;
    this.policy.check(tool.name, path);
    const { id } = modelRef(record);
    const maxResultBytes = contextWindow(id, record, this.config); // a quarter of the window, at four bytes a token
    return tool.execute(args, {
      cwd: this.cwd, path, signal, maxResultBytes, maxBytes: Math.min(MAX_BYTES, maxResultBytes),
      env: { ...this.runtime.env, MINIPLAYER_SESSION_ID: this.transcript.id, MINIPLAYER_MODEL: id },
    });
  }

  // ---- compaction -------------------------------------------------------------------------------

  contextSize(record) {
    const { text, tools } = this.systemFor(record);
    return contextTokens(this.items(), text.length + JSON.stringify(tools).length);
  }

  async compactIfNeeded(record, plan, signal) {
    const { id } = modelRef(record);
    const window = contextWindow(id, record, this.config);
    const { threshold, keep } = compactionLimits(window, this.config.compact);
    const items = this.items();
    if (this.compactionFailed || this.contextSize(record) <= threshold) return;
    await this.compact({ record, items, cut: findCut(items, keep), window, plan, signal });
  }

  /** For /compact: keep only the last turn, however small the session is. */
  async compactNow({ signal } = {}) {
    await this.prepare();
    await this.loadCatalog();
    const release = await this.transcript.lock();
    try {
      const plan = this.plan();
      await this.loadContext();
      const items = this.items();
      const cut = findCut(items, 1, { wholeTurns: true });
      if (cut < 0) return false;
      const { record } = plan.candidates[0];
      return await this.compact({ record, items, cut, window: contextWindow(modelRef(record).id, record, this.config), plan, signal });
    } finally { release(); }
  }

  async compact({ record: current, items, cut, window, plan, signal }) {
    if (cut < 0) return false;
    const path = this.transcript.activePath();
    const previous = path.findLast((entry) => entry.type === 'compaction');
    const ask = async ({ system, prompt }) => {
      let used;
      const startedAt = Date.now();
      const result = await this.select(plan, ({ record }) => {
        used = record;
        return this.generate({ record, prompt, system, messages: [{ role: 'user', content: prompt }], tools: [], signal });
      }, signal);
      return assistantMessage(result, used, startedAt);
    };
    const tokensBefore = this.contextSize(current);
    try {
      const fields = await summarize({ items, cut, previousDetails: previous?.details, window, ask });
      const system = currentSystem(path);
      this.transcript.append('compaction', {
        ...fields, tokensBefore, fromHook: false,
        systemMessage: { role: 'system', content: system.content, sections: system.sections, ...(system.tools.length ? { toolsAdded: system.tools } : {}), timestamp: Date.now() },
      });
      const notes = await this.writeNotes(items.slice(0, cut), window, ask);
      this.runtime.info?.(`[compacted: ${tokensBefore} -> ${this.contextSize(current)} tokens${notes ? `, notes: ${notes}` : ''}]`);
      return true;
    } catch (error) {
      signal?.throwIfAborted();
      this.compactionFailed = true;
      this.runtime.warn?.(`Compaction failed: ${this.redact(String(error.message))}; continuing with the full context`);
      return false;
    }
  }

  /** With `durableMemory`, keep what the project should remember from the part that was cut. */
  async writeNotes(items, window, ask) {
    if (!this.config.durableMemory || !this.policy.allowed('write')) return undefined;
    try {
      const reply = await ask({ system: NOTES_SYSTEM_PROMPT, prompt: `${conversation(items.map((item) => item.message), window)}${NOTES_PROMPT}` });
      const text = contentText(reply.content).trim();
      return text ? await writeSessionNotes(this.cwd, this.redact(text), { check: (path) => this.policy.check('write', path) }) : undefined;
    } catch (error) {
      this.runtime.warn?.(`Could not write session notes: ${this.redact(String(error.message))}`);
      return undefined;
    }
  }
}
