import { suggestModelIds } from './catalog.js';
import { resolveAlias } from './config.js';
import { MiniplayerError } from './errors.js';
import { createProxyRecord, createRoutedPassthroughRecord, knownProviderRoutes } from './providers.js';
import { mockRecord } from './mock.js';

/** A selector is a full `provider/model` id: one lmprice lists, or any model of a provider it routes. */
export function resolveCallableModel(records, selector, aliases = {}) {
  if (typeof selector !== 'string' || selector.length === 0) {
    throw new MiniplayerError('A model id is required');
  }

  const id = resolveAlias(selector, aliases);
  const direct = mockRecord(id) ?? createProxyRecord(id, records);
  if (direct) return { record: direct, selector: id, passthrough: true };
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
