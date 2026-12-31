// Conversions between pi's transcript messages and AI SDK messages.
import { createHash } from 'node:crypto';
import { contentText } from './transcript.js';

const APIS = { anthropic: 'anthropic-messages', openai: 'openai-responses', google: 'google-generative-ai', 'openai-compatible': 'openai-completions' };
const SUMMARY_PREFIX = 'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const BRANCH_PREFIX = 'The following is a summary of a branch that this conversation came back from:\n\n<summary>\n';

/** A model as pi stores it. `provider` and `model` always join back into the full id. */
export function modelRef(record) {
  const id = record.miniplayer?.id ?? record.source_model_id;
  const slash = id.indexOf('/');
  return { id, provider: id.slice(0, slash), model: id.slice(slash + 1), api: APIS[record.miniplayer?.sdk] ?? id.slice(0, slash) };
}

// ---- model result -> transcript ----------------------------------------------------------------

function matchingPriceTier(record, promptTokens) {
  const tiers = Array.isArray(record?.pricing_tiers) ? record.pricing_tiers
    : Array.isArray(record?.api_price_tiers) ? record.api_price_tiers : [];
  return tiers.find((tier) => {
    if (!tier || typeof tier !== 'object') return false;
    const range = tier.prompt_tokens;
    if (!range) return true;
    if (Number.isFinite(range.min) && promptTokens < range.min) return false;
    if (Number.isFinite(range.min_exclusive) && promptTokens <= range.min_exclusive) return false;
    if (Number.isFinite(range.max) && promptTokens > range.max) return false;
    if (Number.isFinite(range.max_exclusive) && promptTokens >= range.max_exclusive) return false;
    return true;
  });
}

const TIER_FIELDS = { input: 'input', output: 'output', input_cache_read: 'cache_read', input_cache_write: 'cache_write_5m' };

/** Pi's usage: `input` excludes cached tokens, `output` includes reasoning, the total is the sum of the four buckets. */
export function normalizeUsage(result, record) {
  const usage = result.usage ?? {};
  const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  const sdk = record.miniplayer?.sdk;
  const cacheRead = count(usage.cachedInputTokens);
  const cacheWrite = count(result.providerMetadata?.anthropic?.cacheCreationInputTokens);
  const reasoning = count(usage.reasoningTokens);
  const input = sdk === 'anthropic' ? count(usage.inputTokens) : Math.max(0, count(usage.inputTokens) - cacheRead);
  const output = count(usage.outputTokens) + (sdk === 'google' ? reasoning : 0);
  const tier = matchingPriceTier(record, input + cacheRead + cacheWrite);
  const rate = (field) => tier?.[TIER_FIELDS[field]] ?? tier?.[`${field}_per_1m_tokens`] ?? record.pricing?.[`${field}_per_1m_tokens`] ?? 0;
  const price = (tokens, field) => (tokens * rate(field)) / 1_000_000;
  const cost = {
    input: price(input, 'input'), output: price(output, 'output'),
    cacheRead: price(cacheRead, 'input_cache_read'), cacheWrite: price(cacheWrite, 'input_cache_write'),
  };
  return {
    input, output, cacheRead, cacheWrite, ...(reasoning ? { reasoning } : {}),
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { ...cost, total: cost.input + cost.output + cost.cacheRead + cost.cacheWrite },
  };
}

const signature = (name, metadata) => (metadata && Object.keys(metadata).length ? { [name]: JSON.stringify(metadata) } : {});

function toolCallBlock(part) {
  const isObject = part.input !== null && typeof part.input === 'object' && !Array.isArray(part.input);
  return {
    type: 'toolCall', id: String(part.toolCallId), name: part.toolName, arguments: isObject ? part.input : {},
    // A string here would break every later request, so the bad text goes into the error only.
    ...(isObject ? {} : { argumentsError: `arguments are not a JSON object: ${String(typeof part.input === 'string' ? part.input : JSON.stringify(part.input)).slice(0, 500)}` }),
    ...signature('thoughtSignature', part.providerMetadata),
  };
}

function contentBlock(part) {
  if (part.type === 'text') return part.text ? { type: 'text', text: part.text, ...signature('textSignature', part.providerMetadata) } : null;
  if (part.type === 'reasoning') {
    return part.text || part.providerMetadata ? { type: 'thinking', thinking: part.text ?? '', ...signature('thinkingSignature', part.providerMetadata) } : null;
  }
  return part.type === 'tool-call' ? toolCallBlock(part) : null;
}

/** The assistant message for an AI SDK result (or plain text). */
export function assistantMessage(result, record, startedAt = Date.now()) {
  const value = typeof result === 'string' ? { text: result } : result;
  const parts = value.content ?? [
    ...(value.text ? [{ type: 'text', text: value.text }] : []),
    ...(value.toolCalls ?? []).map((call) => ({ type: 'tool-call', ...call })),
  ];
  const content = parts.map(contentBlock).filter(Boolean);
  const { provider, model, api } = modelRef(record);
  const finish = value.finishReason ?? 'stop';
  const stopReason = finish === 'length' ? 'length' : content.some((block) => block.type === 'toolCall') ? 'toolUse' : 'stop';
  return {
    role: 'assistant', content, api, provider, model,
    ...(value.response?.modelId ? { responseModel: value.response.modelId } : {}),
    ...(value.response?.id ? { responseId: String(value.response.id) } : {}),
    usage: normalizeUsage(value, record), stopReason,
    ...(!['stop', 'length', 'tool-calls'].includes(finish) ? { rawStopReason: finish } : {}),
    timestamp: Date.now(), durationMs: Date.now() - startedAt,
  };
}

/** The record of a request that failed or was cancelled. It is kept for the reader and never sent back. */
export function failedAssistantMessage(record, { aborted, message }) {
  const { provider, model, api } = modelRef(record);
  return { role: 'assistant', content: [], api, provider, model, usage: normalizeUsage({}, record), stopReason: aborted ? 'aborted' : 'error', errorMessage: message, timestamp: Date.now() };
}

// ---- transcript -> context ---------------------------------------------------------------------

function entryMessage(entry) {
  if (entry.type === 'message') return entry.message?.role ? entry.message : null;
  if (entry.type === 'compaction') return { role: 'compactionSummary', summary: entry.summary, tokensBefore: entry.tokensBefore };
  if (entry.type === 'branch_summary') return { role: 'user', content: `${BRANCH_PREFIX}${entry.summary}</summary>` };
  if (entry.type === 'custom_message') return { role: 'user', content: entry.content };
  return null;
}

/** The prompt and tools in force at the end of a path, folding every system message since the last compaction. */
export function currentSystem(path) {
  const at = path.findLastIndex((entry) => entry.type === 'compaction' && entry.systemMessage);
  const messages = [...(at < 0 ? [] : [path[at].systemMessage]), ...path.slice(at + 1).map((entry) => entry.message).filter((message) => message?.role === 'system')];
  const system = { content: '', sections: {}, tools: [] };
  for (const message of messages) {
    system.content = [system.content, contentText(message.content)].filter(Boolean).join('\n\n');
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) delete system.sections[name];
      else system.sections[name] = value;
    }
    const replaced = [...(message.toolsRemoved ?? []), ...(message.toolsAdded ?? [])].map((tool) => tool.name);
    system.tools = [...system.tools.filter((tool) => !replaced.includes(tool.name)), ...(message.toolsAdded ?? [])];
  }
  return system;
}

/** The system message that turns `current` into `wanted`, or null when nothing changed. */
export function systemPatch(current, wanted) {
  const sections = {};
  for (const name of Object.keys(current.sections)) if (wanted.sections[name] === undefined) sections[name] = null;
  for (const [name, value] of Object.entries(wanted.sections)) if (current.sections[name] !== value) sections[name] = value;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const toolsAdded = wanted.tools.filter((tool) => !current.tools.some((known) => same(known, tool)));
  const toolsRemoved = current.tools.filter((tool) => !wanted.tools.some(({ name }) => name === tool.name)).map(({ name }) => ({ name }));
  if (!Object.keys(sections).length && !toolsAdded.length && !toolsRemoved.length) return null;
  return {
    role: 'system', content: '', ...(Object.keys(sections).length ? { sections } : {}),
    ...(toolsAdded.length ? { toolsAdded } : {}), ...(toolsRemoved.length ? { toolsRemoved } : {}),
  };
}

/** What the model may see of a path: the latest compaction, the entries it kept (`kept`), and everything after it. */
export function contextEntries(path) {
  const at = path.findLastIndex((entry) => entry.type === 'compaction');
  const from = at < 0 ? -1 : path.findIndex((entry) => entry.id === path[at].firstKeptEntryId);
  const kept = from >= 0 && from < at
    ? path.slice(from, at).filter((entry) => entry.type !== 'compaction' && entry.message?.role !== 'system') : [];
  const selected = at < 0 ? path : [path[at], ...kept, ...path.slice(at + 1)];
  const edits = new Map(selected.filter((entry) => entry.type === 'context_edit').map((entry) => [entry.targetId, entry.replacement]));
  return selected.flatMap((entry) => {
    const message = entryMessage(entry);
    if (!message || edits.get(entry.id) === null) return [];
    return [{ id: entry.id, ...(kept.includes(entry) ? { kept: true } : {}), message: edits.has(entry.id) ? { ...message, content: edits.get(entry.id).content } : message }];
  });
}

// ---- context -> AI SDK messages ----------------------------------------------------------------

function userText(message) {
  if (message.role === 'compactionSummary') return `${SUMMARY_PREFIX}${message.summary}\n</summary>`;
  return `Ran \`${message.command}\`\n${message.output || '(no output)'}`; // pi's bashExecution
}

function options(name, block) {
  if (!block[name]) return {};
  try {
    const value = JSON.parse(block[name]);
    return value && typeof value === 'object' ? { providerOptions: value } : {};
  } catch { return {}; }
}

function safeCallId(id) {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(id)) return id;
  return `call_${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

/**
 * Messages for one request. `tools` says whether tool definitions are sent with it: without them, tool history is
 * plain text, because some providers reject calls to tools they were not told about.
 */
export function toModelMessages(messages, { record, tools }) {
  const target = modelRef(record);
  const vision = record.capabilities?.supports_vision !== false;
  const imagesInResults = target.api !== 'openai-completions'; // that SDK turns them into base64 text
  const out = [];
  const pending = new Map(); // call id in the transcript -> { id: id sent, name }
  let laterImages = [];

  const pushUser = (parts) => {
    if (parts.length === 0) return;
    const last = out.at(-1);
    // Some chat templates reject two user messages in a row.
    if (last?.role === 'user') last.content.push(...parts);
    else out.push({ role: 'user', content: [...parts] });
  };
  const image = (block) => ({ type: 'image', image: block.data, mediaType: block.mimeType });
  const userParts = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? []).map((block) => {
    if (block.type !== 'image') return { type: 'text', text: block.text ?? '' };
    return vision ? image(block) : { type: 'text', text: '(image omitted: model does not support images)' };
  });
  const pushResult = (call, content, isError) => {
    const images = content.filter((block) => block.type === 'image');
    const text = [contentText(content), ...(images.length && !vision ? ['(tool image omitted: model does not support images)'] : [])].filter(Boolean).join('\n');
    const visible = vision ? images : [];
    if (!tools) return pushUser([{ type: 'text', text: `[Result of tool ${call.name}]\n${text}` }, ...visible.map(image)]);
    if (!imagesInResults) laterImages.push(...visible.map(image));
    const output = visible.length && imagesInResults
      ? { type: 'content', value: [{ type: 'text', text }, ...visible.map((block) => ({ type: 'media', data: block.data, mediaType: block.mimeType }))] }
      : { type: isError ? 'error-text' : 'text', value: text };
    return out.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: call.id, toolName: call.name, output }] });
  };
  const closeCalls = () => {
    for (const call of pending.values()) pushResult(call, [{ type: 'text', text: 'No result provided' }], true);
    pending.clear();
    if (laterImages.length) pushUser([{ type: 'text', text: 'Images from the tool results above:' }, ...laterImages]);
    laterImages = [];
  };

  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'toolResult') {
      const call = pending.get(message.toolCallId);
      if (call) { pushResult(call, message.content ?? [], message.isError); pending.delete(message.toolCallId); }
      continue;
    }
    closeCalls();
    if (message.role !== 'assistant') {
      if (!message.excludeFromContext) pushUser(userParts(message.content ?? userText(message)));
      continue;
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    const same = message.provider === target.provider && message.model === target.model;
    const parts = (message.content ?? []).flatMap((block) => {
      if (block.type === 'text') return block.text ? [{ type: 'text', text: block.text, ...(same && tools ? options('textSignature', block) : {}) }] : [];
      if (block.type === 'thinking') return same && tools ? [{ type: 'reasoning', text: block.thinking, ...options('thinkingSignature', block) }] : [];
      if (block.type !== 'toolCall') return [];
      const id = same ? block.id : safeCallId(block.id);
      pending.set(block.id, { id, name: block.name });
      return tools
        ? [{ type: 'tool-call', toolCallId: id, toolName: block.name, input: block.arguments ?? {}, ...(same ? options('thoughtSignature', block) : {}) }]
        : [{ type: 'text', text: `[Called tool ${block.name} with ${JSON.stringify(block.arguments ?? {})}]` }];
    });
    if (parts.some((part) => part.type !== 'reasoning')) out.push({ role: 'assistant', content: parts });
  }
  closeCalls();
  return out.map(simplify);
}

/** Text-only messages go out as plain strings, which every OpenAI-style server accepts. */
function simplify(message) {
  if (message.role === 'tool' || message.content.some((part) => part.type !== 'text' || part.providerOptions)) return message;
  return { ...message, content: message.content.map((part) => part.text).join('\n\n') };
}
