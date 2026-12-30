import { MiniplayerError } from './errors.js';
import { randomUUID } from 'node:crypto';

const MODELS = new Set(['Echo', 'RateLimit', 'ServerError', 'Adder', 'Compactor', 'Tools']);

export function mockRecord(selector) {
  if (typeof selector !== 'string' || !selector.startsWith('mock/')) return null;
  const model = selector.slice('mock/'.length);
  if (!MODELS.has(model)) return null;
  return {
    record_id: `mock:${model}`,
    source: 'mock',
    provider: 'mock',
    mode: 'chat',
    gateway_id: null,
    vendor_model_id: model,
    source_model_id: selector,
    canonical_slug: null,
  };
}

export function isMockRecord(record) {
  return record?.source === 'mock' && record?.provider === 'mock' && MODELS.has(record.vendor_model_id);
}

export class MockProviderError extends MiniplayerError {
  constructor(model, status, message) {
    super(message);
    this.name = 'MockProviderError';
    this.statusCode = status;
    this.data = { provider: 'mock', model, status, message };
  }
}

function numericPrompt(prompt) {
  const valueText = prompt.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(valueText)) {
    throw new MiniplayerError('Adder expects a finite decimal number');
  }
  const value = Number(valueText);
  if (!Number.isFinite(value)) throw new MiniplayerError('Adder expects a finite decimal number');
  return value;
}

const summaryPrompt = /^You are a context summarization assistant/;

/** The user's prompt is a JSON array of `{ name, input }`: call those tools, then answer with their results. */
function mockTools(prompt, messages) {
  const results = messages.slice(messages.findLastIndex((message) => message.role === 'user') + 1)
    .flatMap((message) => (message.role === 'tool' ? message.content : []));
  if (results.length) return { text: results.map(({ output }) => String(output.value)).join('\n') };
  const last = messages.at(-1)?.content;
  if (typeof last === 'string' && last.startsWith('[Result of tool')) return { text: last }; // tool history without tools
  let calls;
  try { calls = JSON.parse(prompt); } catch { return { text: prompt }; }
  if (!Array.isArray(calls)) return { text: prompt };
  return { toolCalls: calls.map(({ name, input }, i) => ({ toolCallId: `mock_${i}`, toolName: name, input })), finishReason: 'tool-calls' };
}

/** Deterministic, keyless provider used only by miniplayer protocol tests. Returns one step in the AI SDK's shape. */
export async function generateMock({ record, prompt, messages = [], system = '', signal }) {
  signal?.throwIfAborted();
  const model = record.vendor_model_id;
  if (model === 'RateLimit') throw new MockProviderError(model, 429, 'mock rate limit exceeded');
  if (model === 'ServerError') throw new MockProviderError(model, 503, 'mock temporary server error');
  let result;
  if (summaryPrompt.test(system)) result = { text: `## Goal\n${model} compacted summary` };
  else if (model === 'Adder') {
    // The total so far is the last answer in the conversation.
    const last = messages.findLast((message) => message.role === 'assistant');
    const total = numericPrompt(prompt) + (last ? Number(last.content) : 0);
    if (!Number.isFinite(total)) throw new MiniplayerError('Adder result is not finite');
    result = { text: String(total) };
  } else result = model === 'Tools' ? mockTools(prompt, messages) : { text: prompt };
  return { finishReason: 'stop', ...result, response: { id: `mock-${randomUUID()}`, modelId: model } };
}
