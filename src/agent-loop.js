// One conversation: every command that talks to a model goes through Agent.turn(). It makes one model step at a
// time, writes each message to the transcript before acting on it, and is the only place that runs tools.
import { NOTES_PROMPT, NOTES_SYSTEM_PROMPT, compactionLimits, contextTokens, contextWindow, conversation, estimateTokens, findCut, summarize } from './compaction.js';
import { catalogTtlMs } from './catalog.js';
import { configPath, obsoleteModelConfigNotice } from './config.js';
import { loadContextFiles, loadMemoryIndex, promptSections } from './context.js';
import { MiniplayerError } from './errors.js';
import { assistantMessage, contextEntries, currentSystem, failedAssistantMessage, modelRef, systemPatch, toModelMessages } from './messages.js';
import { writeSessionNotes } from './notes.js';
import { createPolicy } from './permissions.js';
import { isMockRecord } from './mock.js';
import { generateFromPool, MODEL_SELECTION_HINT } from './pool.js';
import { generateStep, parseRateLimitError } from './providers.js';
import { createRedactor } from './redact.js';
import { BlockedModelError, resolveCallableModel } from './selector.js';
import { catalogPool } from './selection.js';
import { createTools, toolArguments } from './tools/index.js';
import { resolveToolPath } from './tools/paths.js';
import { MAX_BYTES } from './tools/truncate.js';
import { contentText, sessionsDirectory } from './transcript.js';

export const DEFAULT_MAX_STEPS = 100;
export const isMockId = (id) => typeof id === 'string' && id.startsWith('mock/');

export class Agent {
  /**
   * `system` replaces the whole prompt. `tools: false` means none are declared and tool history is sent as text.
   * `loadRecords` is called on the first turn and again when the catalog TTL expires.
   */
  constructor({ runtime, config = {}, loadRecords, transcript, selector, system, bare = false, tools = !bare, permissions, contextFiles, timeoutMs, onModelNotice }) {
    Object.assign(this, { runtime, config, loadRecords, transcript, selector, system, bare, permissions, contextFiles, timeoutMs, onModelNotice });
    this.cwd = transcript.cwd;
    this.tools = tools ? createTools(config) : [];
    this.warned = new Set();
    this.tpmLimits = new Map();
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
    if (!this.records || Date.now() >= this.catalogExpiresAt) {
      this.records = await this.loadRecords();
      this.catalogExpiresAt = Date.now() + catalogTtlMs(this.runtime.env);
      this.redact = createRedactor({ records: this.records, config: this.config, env: this.runtime.env });
    }
    const notice = obsoleteModelConfigNotice(this.config, this.runtime.env);
    if (notice && !this.runtime.warnedObsoleteModelConfig) {
      this.runtime.warnedObsoleteModelConfig = true;
      this.emitNotice(notice);
    }
  }

  async runTurn(text, signal, onEvent) {
    // Without a usable model this throws before anything is written.
    const candidates = await this.selectModels(signal);
    let { record } = candidates[0];
    const automatic = this.selector === undefined && this.transcript.lastModel === undefined;
    await this.loadContext();
    this.syncSystem(record);
    this.transcript.appendMessage({ role: 'user', content: [{ type: 'text', text }] });
    this.compactionFailed = false;
    const maxSteps = this.config.maxSteps ?? DEFAULT_MAX_STEPS;
    for (let step = 0; step < maxSteps; step += 1) {
      await this.compactIfNeeded(record, signal);
      let compactedForRateLimit = false;
      let startedAt;
      let result;
      for (;;) {
        startedAt = Date.now();
        try {
          result = step === 0 && automatic && !compactedForRateLimit
            ? await generateFromPool(candidates, (candidate, { hasNext }) => {
              record = candidate.record;
              this.runtime.info?.(`model: ${this.redact(candidate.selector)}`);
              return this.request(record, text, signal, { failoverOnRateLimit: hasNext });
            }, { signal, debug: message => this.runtime.debug?.(this.redact(message)) })
            : await this.request(record, text, signal);
          signal?.throwIfAborted();
          break;
        } catch (error) {
          if (!signal?.aborted && !compactedForRateLimit && error?.statusCode === 429
            && await this.compactForRateLimit(record, error, signal)) {
            compactedForRateLimit = true;
            continue;
          }
          const message = this.redact(String(error?.message ?? error));
          const aborted = Boolean(signal?.aborted);
          this.transcript.appendMessage(failedAssistantMessage(record, { aborted, message: aborted ? 'Request was aborted' : message }));
          throw this.redactError(error, message);
        }
      }
      const { provider, model, id } = modelRef(record);
      if (this.transcript.lastModel !== id) this.transcript.append('model_change', { provider, modelId: model });
      this.syncSystem(record);
      const reply = this.uniqueCallIds(assistantMessage(result, record, startedAt));
      this.transcript.appendMessage(reply);
      const answer = contentText(reply.content);
      if (answer) onEvent({ type: 'text', text: answer });
      const calls = reply.content.filter((block) => block.type === 'toolCall');
      if (calls.length === 0) {
        const usage = this.usageSummary(record);
        if (usage) onEvent({ type: 'usage', ...usage });
        return answer;
      }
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

  /** An explicit option overrides the saved model; otherwise only a new session chooses from the catalog. */
  async selectModels(signal) {
    const id = this.selector ?? this.transcript.lastModel;
    if (id === undefined) {
      const candidates = await catalogPool(this.records, {
        config: this.config, env: this.runtime.env, fetchImpl: this.runtime.fetch, signal,
        requireTools: this.tools.some(tool => this.policy.allowed(tool.name)),
      });
      if (candidates.length) return candidates;
      throw new MiniplayerError(`No usable catalog default. ${MODEL_SELECTION_HINT}`);
    }
    const source = this.selector !== undefined ? 'the -m/--model option' : `session "${this.transcript.id}"`;
    let selection;
    try {
      selection = resolveCallableModel(this.records, id, { source });
    } catch (error) {
      if (error instanceof BlockedModelError) error.message = this.redact(error.message);
      throw error;
    }
    const { selector, record, notice } = selection;
    const key = `blocked:${selector}`;
    if (notice && !this.warned.has(key)) {
      this.warned.add(key);
      this.emitNotice(notice);
    }
    this.runtime.debug?.(`using model "${selector}"`);
    return [{ record, selector }];
  }

  emitNotice(notice) {
    const message = this.redact(notice);
    this.runtime.warn?.(message);
    this.onModelNotice?.(message);
  }

  reportInfo(notice) {
    const message = this.redact(notice);
    this.runtime.info?.(message);
    this.onModelNotice?.(message);
  }

  reportRateLimitWait({ delayMs, rateLimit }) {
    const seconds = Number((delayMs / 1000).toFixed(1));
    this.reportInfo(`[rate limit: ${rateLimit?.isTpm ? 'tokens per minute reached; ' : ''}waiting ${seconds}s]`);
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

  request(record, prompt, signal, options) {
    const { text, tools } = this.systemFor(record);
    return this.generate({
      estimatedTokens: this.contextSize(record),
      onRetry: (retry) => this.reportRateLimitWait(retry),
      ...options, record, prompt, tools, signal,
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

  usageSummary(record) {
    const path = this.transcript.activePath();
    if (!path.some((entry) => (entry.message?.usage?.totalTokens ?? entry.usage?.totalTokens ?? 0) > 0)) return null;
    const { id } = modelRef(record);
    const size = contextWindow(id, record, this.config);
    const used = this.contextSize(record);
    const totalCost = path.reduce((sum, entry) => sum + (entry.message?.usage?.cost?.total ?? entry.usage?.cost?.total ?? 0), 0);
    const priced = Number.isFinite(record?.pricing?.input_per_1m_tokens)
      || Number.isFinite(record?.pricing?.output_per_1m_tokens)
      || (Array.isArray(record?.pricing_tiers) && record.pricing_tiers.length > 0)
      || (Array.isArray(record?.api_price_tiers) && record.api_price_tiers.length > 0);
    return {
      used,
      size,
      ...(priced || totalCost > 0 ? { cost: Number(totalCost.toFixed(6)) } : {}),
    };
  }

  async currentUsage(signal) {
    try {
      const path = this.transcript.activePath();
      if (!path.some((entry) => (entry.message?.usage?.totalTokens ?? entry.usage?.totalTokens ?? 0) > 0)) return null;
      await this.loadCatalog();
      let record;
      try {
        [{ record }] = await this.selectModels(signal);
      } catch {
        const saved = this.selector ?? this.transcript.lastModel;
        record = this.records?.find((item) => item?.miniplayer?.id === saved);
        if (!record) return null;
      }
      await this.loadContext();
      return this.usageSummary(record);
    } catch {
      return null;
    }
  }

  async compactIfNeeded(record, signal) {
    const { id } = modelRef(record);
    const window = contextWindow(id, record, this.config);
    const tpm = this.tpmLimits.get(id);
    let { threshold, keep } = compactionLimits(window, this.config.compact, record);
    if (tpm) {
      const bounded = compactionLimits(Math.min(window, tpm));
      threshold = Math.min(threshold, bounded.threshold);
      keep = Math.min(keep, bounded.keep);
    }
    const items = this.items();
    if (this.compactionFailed || this.contextSize(record) <= threshold) return;
    const primaryCut = findCut(items, keep);
    const cut = primaryCut >= 0 ? primaryCut : findCut(items, 1, { wholeTurns: true });
    await this.compact({ record, items, cut, window: tpm ? Math.min(window, tpm) : window, signal });
  }

  async compactForRateLimit(record, error, signal) {
    const before = this.contextSize(record);
    const rateLimit = parseRateLimitError(error, before);
    if (!rateLimit.requestExceedsLimit) return false;
    const { id } = modelRef(record);
    const limit = rateLimit.limit ?? Math.max(1_000, Math.floor(before / 2));
    this.tpmLimits.set(id, Math.min(this.tpmLimits.get(id) ?? Infinity, limit));
    const window = Math.min(contextWindow(id, record, this.config), limit);
    const { keep } = compactionLimits(window);
    const items = this.items();
    const primaryCut = findCut(items, keep);
    const cut = primaryCut >= 0 ? primaryCut : findCut(items, 1);
    if (cut < 0) {
      this.reportInfo(`[rate limit: request exceeds ${limit} tokens/min; nothing earlier to compact]`);
      return false;
    }
    const keptTokens = items.slice(cut).reduce(
      (sum, { message }) => sum + (message.role === 'system' ? 0 : estimateTokens(message)),
      0,
    );
    if (keptTokens >= limit) {
      this.reportInfo(`[rate limit: request exceeds ${limit} tokens/min; newest context alone exceeds limit]`);
      return false;
    }
    return this.compact({
      record, items, cut, window, signal,
      formatNotice: (after, notes) => `[rate limit: request exceeds ${limit} tokens/min; compacted ${before} -> ${after} tokens${notes ? `, notes: ${notes}` : ''}]`,
    });
  }

  /** For /compact: keep only the last turn, however small the session is. */
  async compactNow({ signal } = {}) {
    await this.prepare();
    await this.loadCatalog();
    const release = await this.transcript.lock();
    try {
      const [{ record }] = await this.selectModels(signal);
      await this.loadContext();
      const items = this.items();
      const cut = findCut(items, 1, { wholeTurns: true });
      if (cut < 0) return false;
      return await this.compact({ record, items, cut, window: contextWindow(modelRef(record).id, record, this.config), signal });
    } finally { release(); }
  }

  async compact({ record: current, items, cut, window, signal, formatNotice }) {
    if (cut < 0) return false;
    const path = this.transcript.activePath();
    const previous = path.findLast((entry) => entry.type === 'compaction');
    const ask = async ({ system, prompt }) => {
      signal?.throwIfAborted();
      const startedAt = Date.now();
      const result = await this.generate({
        record: current, prompt, system, messages: [{ role: 'user', content: prompt }], tools: [], signal,
        onRetry: (retry) => this.reportRateLimitWait(retry),
      });
      return assistantMessage(result, current, startedAt);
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
      const after = this.contextSize(current);
      this.reportInfo(formatNotice
        ? formatNotice(after, notes)
        : `[compacted: ${tokensBefore} -> ${after} tokens${notes ? `, notes: ${notes}` : ''}]`);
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
