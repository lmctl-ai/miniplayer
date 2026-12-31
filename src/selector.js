import { blockedModel, suggestModelIds } from './catalog.js';
import { MiniplayerError } from './errors.js';
import { createProxyRecord, createRoutedPassthroughRecord, knownProviderRoutes, PROXY_PROVIDER } from './providers.js';
import { mockRecord } from './mock.js';

export class BlockedModelError extends MiniplayerError {}

const PROXY_PREFIX = `${PROXY_PROVIDER}/`;
const blockedSelection = (records, id) => blockedModel(records, id.startsWith(PROXY_PREFIX) ? id.slice(PROXY_PREFIX.length) : id);

function blockedNotice(id, blocked, source) {
  const replacement = typeof blocked.replacement === 'string' && blocked.replacement
    ? id.startsWith(PROXY_PREFIX) && !blocked.replacement.startsWith(PROXY_PREFIX) ? PROXY_PREFIX + blocked.replacement : blocked.replacement
    : null;
  const from = source ? `; set in ${source}` : '';
  return `Model "${id}" is old${replacement ? `; replacement: "${replacement}"` : ''}${from}.`.replace(/\s+/gu, ' ');
}

/** A selector is a full `provider/model` id: one lmprice lists, or any model of a provider it routes. */
export function resolveCallableModel(records, id, { source } = {}) {
  if (typeof id !== 'string' || id.length === 0) {
    throw new MiniplayerError('A model id is required');
  }

  const blocked = blockedSelection(records, id);
  const notice = blocked ? blockedNotice(id, blocked, source) : undefined;
  const diagnostic = notice ? { notice } : {};
  const direct = mockRecord(id) ?? createProxyRecord(id, records);
  if (direct) return { record: direct, selector: id, passthrough: true, ...diagnostic };
  // A tombstone takes precedence even if another row still carries a direct route.
  if (notice) throw new BlockedModelError(notice);
  const listed = records.find((record) => record?.miniplayer?.id === id);
  if (listed) return { record: listed, selector: id, passthrough: false };
  const routed = createRoutedPassthroughRecord(id, records);
  if (routed) return { record: routed, selector: id, passthrough: true };

  const providers = [...knownProviderRoutes(records).keys()].sort();
  if (id.startsWith('mock/')) throw new MiniplayerError(`No model matches "${id}": Unknown mock model`);
  if (providers.length === 0) {
    throw new MiniplayerError(`No route for model "${id}": the model catalog has no miniplayer routes. `
      + 'Refresh it with MINIPLAYER_PRICE_TTL=0, or point MINIPLAYER_CATALOG at a current one.');
  }
  const provider = id.includes('/') ? id.slice(0, id.indexOf('/')) : null;
  const reason = provider === null
    ? 'use the full provider/model id'
    : providers.includes(provider)
      ? 'not a valid model name'
      : `unknown provider "${provider}" (known providers: ${providers.join(', ')})`;
  const suggestions = suggestModelIds(records, id);
  throw new MiniplayerError(`No model matches "${id}": ${reason}.${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''}`);
}
