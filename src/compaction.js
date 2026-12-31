// Context compaction: summarise the older part of a session once it no longer fits the model's window.
// The summary prompt follows pi's; see THIRD_PARTY_NOTICES.md.
import { contentText } from './transcript.js';

export const DEFAULT_WINDOW_TOKENS = 100_000;
export const DEFAULT_COMPACT_TOKENS = 200_000;
const RESERVE_TOKENS = 16_384;
const KEEP_TOKENS = 20_000;
const IMAGE_TOKENS = 1_200;
const TOOL_RESULT_CHARS = 2_000;

export const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const FORMAT = `Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user, or "(none)"]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue, or "(none)"]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;
const FIRST_SUMMARY = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.\n\n${FORMAT}`;
const NEXT_SUMMARY = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- If something is no longer relevant, you may remove it

${FORMAT}`;

export function contextWindow(id, record, config = {}) {
  return config.contextWindow?.[id] ?? record?.context_window?.total_tokens ?? record?.context_window?.input_tokens ?? DEFAULT_WINDOW_TOKENS;
}

const perToken = (perMillion) => (Number.isFinite(perMillion) ? perMillion / 1_000_000 : undefined);
const isHigherRate = (candidate, base) => Number.isFinite(candidate) && Number.isFinite(base) && candidate > base * (1 + 1e-9);

/** Lowest prompt-token boundary in a catalog record above which a longer prompt costs more. */
export function priceTierTokens(record) {
  if (!record || typeof record !== 'object') return undefined;
  const limits = [];
  const pricing = record.pricing ?? {};
  const tiers = Array.isArray(record.pricing_tiers) ? record.pricing_tiers
    : Array.isArray(record.api_price_tiers) ? record.api_price_tiers : [];
  const ranged = tiers
    .filter((tier) => tier && typeof tier === 'object' && tier.prompt_tokens && typeof tier.prompt_tokens === 'object')
    .map((tier) => ({ tier, start: tier.prompt_tokens.min_exclusive ?? tier.prompt_tokens.min ?? 0 }))
    .sort((a, b) => a.start - b.start);
  const tierPairs = [
    ['input', pricing.input_per_1m_tokens],
    ['output', pricing.output_per_1m_tokens],
    ['cache_read', pricing.input_cache_read_per_1m_tokens],
    ['cache_write_5m', pricing.input_cache_write_per_1m_tokens],
    ['cache_write_1h', undefined],
    ['input_per_1m_tokens', pricing.input_per_1m_tokens],
    ['output_per_1m_tokens', pricing.output_per_1m_tokens],
  ];
  for (let i = 0; i < ranged.length; i += 1) {
    const { tier, start } = ranged[i];
    if (start <= 0 && i === 0) continue;
    const earlier = ranged.slice(0, i).map((item) => item.tier);
    const higher = tierPairs.some(([field, baseScalar]) => (
      earlier.some((prev) => isHigherRate(tier[field], prev[field]))
      || (earlier.length === 0 && isHigherRate(tier[field], baseScalar))
    ));
    if (higher) {
      const prev = ranged[i - 1]?.tier.prompt_tokens;
      const bound = tier.prompt_tokens.min_exclusive ?? tier.prompt_tokens.min ?? prev?.max ?? prev?.max_exclusive;
      if (Number.isFinite(bound) && bound > 0) limits.push(bound);
    }
  }

  const scf = pricing.source_cost_fields ?? {};
  const baseCostFor = (key) => {
    if (/^input_cost_per_token_above_/i.test(key)) return pricing.input_per_token ?? perToken(pricing.input_per_1m_tokens) ?? scf.input_cost_per_token;
    if (/^output_cost_per_token_above_/i.test(key)) return pricing.output_per_token ?? perToken(pricing.output_per_1m_tokens) ?? scf.output_cost_per_token;
    if (/^cache_read_input_token_cost_above_/i.test(key)) {
      return pricing.input_cache_read_per_token ?? perToken(pricing.input_cache_read_per_1m_tokens) ?? scf.cache_read_input_token_cost;
    }
    if (/^cache_creation_input_token_cost_above_12hr_above_/i.test(key)) {
      return scf.cache_creation_input_token_cost_above_12hr ?? pricing.input_cache_write_per_token ?? perToken(pricing.input_cache_write_per_1m_tokens);
    }
    if (/^cache_creation_input_token_cost_above_1hr_above_/i.test(key)) {
      return scf.cache_creation_input_token_cost_above_1hr ?? pricing.input_cache_write_per_token ?? perToken(pricing.input_cache_write_per_1m_tokens);
    }
    if (/^cache_creation_input_token_cost_above_/i.test(key)) {
      return pricing.input_cache_write_per_token ?? perToken(pricing.input_cache_write_per_1m_tokens) ?? scf.cache_creation_input_token_cost;
    }
    return undefined;
  };
  for (const [key, value] of Object.entries(scf)) {
    if (!Number.isFinite(value) || value <= 0 || /(?:^|_)(?:batches|flex|priority|ultrafast|decisions)(?:$|_)/i.test(key)) continue;
    const match = /above_(\d+(?:\.\d+)?)(k|m)?_tokens$/i.exec(key);
    if (!match) continue;
    const base = baseCostFor(key);
    if (base === undefined ? /^(?:input|output)_cost_per_token_above_/i.test(key) : isHigherRate(value, base)) {
      const unit = match[2]?.toLowerCase();
      const multiplier = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
      limits.push(Math.floor(Number(match[1]) * multiplier));
    }
  }
  return limits.length ? Math.min(...limits) : undefined;
}

/** When to compact and how much recent context to keep. Overrides win; otherwise cap at 200k and below any price tier. */
export function compactionLimits(window, { thresholdTokens, thresholdRatio } = {}, record) {
  const override = thresholdTokens ?? (thresholdRatio === undefined ? undefined : Math.floor(window * thresholdRatio));
  if (override !== undefined) {
    return {
      threshold: override,
      keep: Math.min(KEEP_TOKENS, Math.floor(override * 0.4)),
    };
  }
  const tier = priceTierTokens(record);
  const cap = tier && tier < window ? tier : window;
  return {
    threshold: Math.min(DEFAULT_COMPACT_TOKENS, cap - Math.min(RESERVE_TOKENS, Math.floor(cap / 4))),
    keep: Math.min(KEEP_TOKENS, Math.floor(cap * 0.4)),
  };
}

export function estimateTokens(message) {
  if (message.role === 'compactionSummary') return Math.ceil(message.summary.length / 4);
  if (typeof message.content === 'string') return Math.ceil(message.content.length / 4);
  return (message.content ?? []).reduce((sum, block) => sum + (block.type === 'image' ? IMAGE_TOKENS
    : Math.ceil((block.text ?? block.thinking ?? `${block.name}${JSON.stringify(block.arguments)}`).length / 4)), 0);
}

/** The size of the next request: what the provider last counted plus everything since, else an estimate of it all. */
export function contextTokens(items, promptChars = 0) {
  const counted = items.findLastIndex(({ message, kept }) => !kept && message.role === 'assistant'
    && !['error', 'aborted'].includes(message.stopReason) && message.usage?.totalTokens > 0);
  const base = counted >= 0 ? items[counted].message.usage.totalTokens : Math.ceil(promptChars / 4);
  return items.slice(counted + 1).reduce((sum, { message }) => sum + (message.role === 'system' ? 0 : estimateTokens(message)), base);
}

/** The first item to keep, or -1 when there is nothing to summarise. A tool result is never cut from its call. */
export function findCut(items, keep, { wholeTurns = false } = {}) {
  const start = items[0]?.message.role === 'compactionSummary' ? 1 : 0;
  const roles = wholeTurns ? ['user'] : ['user', 'assistant'];
  const cuts = items.flatMap(({ message }, i) => (i >= start && roles.includes(message.role) ? [i] : []));
  let tokens = 0;
  for (let i = items.length - 1; i >= start; i -= 1) {
    if (items[i].message.role !== 'system') tokens += estimateTokens(items[i].message);
    if (tokens < keep) continue;
    const cut = cuts.find((at) => at >= i) ?? cuts.at(-1) ?? -1;
    return items.slice(start, cut).some(({ message }) => message.role !== 'system') ? cut : -1;
  }
  return -1;
}

function serialize(messages) {
  return messages.flatMap((message) => {
    const text = contentText(message.content);
    if (message.role === 'user') return [`[User]: ${text}`];
    if (message.role === 'toolResult') {
      return [`[Tool result]: ${text.length > TOOL_RESULT_CHARS ? `${text.slice(0, TOOL_RESULT_CHARS)}\n\n[... ${text.length - TOOL_RESULT_CHARS} more characters truncated]` : text}`];
    }
    if (message.role !== 'assistant') return [];
    const calls = message.content.filter((block) => block.type === 'toolCall')
      .map((call) => `${call.name}(${Object.entries(call.arguments).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(', ')})`);
    return [...(text ? [`[Assistant]: ${text}`] : []), ...(calls.length ? [`[Assistant tool calls]: ${calls.join('; ')}`] : [])];
  }).join('\n\n');
}

function touchedFiles(messages, previous = {}) {
  const read = new Set(previous.readFiles);
  const modified = new Set(previous.modifiedFiles);
  for (const call of messages.flatMap((message) => (message.role === 'assistant' ? message.content : [])).filter((block) => block.type === 'toolCall')) {
    if (typeof call.arguments?.path !== 'string') continue;
    if (call.name === 'read') read.add(call.arguments.path);
    if (call.name === 'edit' || call.name === 'write') modified.add(call.arguments.path);
  }
  return { readFiles: [...read].filter((path) => !modified.has(path)).sort(), modifiedFiles: [...modified].sort() };
}

const fileList = (tag, files) => (files.length ? `\n\n<${tag}>\n${files.join('\n')}\n</${tag}>` : '');

export const NOTES_PROMPT = `The messages above are a conversation between a user and an AI assistant working on a project. Write notes for future sessions on this project, in Markdown: architecture decisions, conventions, pitfalls and findings worth keeping. Start with one "# " heading. Leave out what only matters to this conversation, and never include secrets.`;
export const NOTES_SYSTEM_PROMPT = 'You write project notes. Read the conversation you are given and output only the notes. Do NOT continue the conversation or answer questions in it.';

/** The conversation being cut off as text, limited to what the model can read. */
export function conversation(messages, window) {
  const text = serialize(messages);
  const limit = Math.floor(window * 2.5); // characters; leaves room for the instructions and the answer
  return `<conversation>\n${text.length > limit ? `[... earlier conversation left out]\n${text.slice(-limit)}` : text}\n</conversation>\n\n`;
}

/**
 * Summarise everything before `cut`. `ask({ system, prompt })` makes one tool-free request and returns an assistant
 * message. Returns the fields of a compaction entry.
 */
export async function summarize({ items, cut, previousDetails, window, ask }) {
  const previous = items[0].message.role === 'compactionSummary' ? items[0].message.summary : null;
  const messages = items.slice(previous === null ? 0 : 1, cut).map((item) => item.message);
  const prompt = conversation(messages, window)
    + (previous === null ? FIRST_SUMMARY : `<previous-summary>\n${previous}\n</previous-summary>\n\n${NEXT_SUMMARY}`);
  const reply = await ask({ system: SUMMARY_SYSTEM_PROMPT, prompt });
  if (reply.stopReason === 'length') throw new Error('the summary hit the output limit and is incomplete');
  const text = contentText(reply.content).trim();
  if (!text) throw new Error('the model returned no summary');
  const details = touchedFiles(messages, previousDetails);
  return {
    summary: `${text}${fileList('read-files', details.readFiles)}${fileList('modified-files', details.modifiedFiles)}`,
    firstKeptEntryId: items[cut].id, details, usage: reply.usage,
  };
}
