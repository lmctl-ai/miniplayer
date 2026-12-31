import { blockedModelIds } from './catalog.js';
import { resolveProviderRoute } from './providers.js';

const priceOf = (record) => {
  const { input_per_1m_tokens: input, output_per_1m_tokens: output } = record.pricing ?? {};
  return [input, output].every(value => Number.isFinite(value) && value >= 0) ? input + output : Infinity;
};
const createdAt = record => Number.isFinite(record.created_unix) ? record.created_unix : -Infinity;
const byId = (a, b) => a.miniplayer.id < b.miniplayer.id ? -1 : a.miniplayer.id > b.miniplayer.id ? 1 : 0;
const byPriority = (a, b) => priceOf(a) - priceOf(b) || createdAt(b) - createdAt(a) || byId(a, b);

async function localModels(baseURL, fetchImpl, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, 1500);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    const endpoint = new URL(baseURL);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return [];
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/models`;
    const response = await fetchImpl(endpoint, { redirect: 'error', signal: controller.signal });
    if (!response.ok) return [];
    const result = await response.json();
    return Array.isArray(result?.data) ? result.data.flatMap(item => typeof item?.id === 'string' ? [item.id] : []) : [];
  } catch {
    signal?.throwIfAborted();
    return [];
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}

/** Choose one cheap, current catalog model per available provider; no guessed IDs. */
export async function catalogPool(records, { config = {}, env = process.env, fetchImpl = globalThis.fetch, signal, now = Date.now(), requireTools = true } = {}) {
  const blocked = blockedModelIds(records);
  const local = new Map();
  const candidates = await Promise.all(records.map(async record => {
    const spec = record.miniplayer;
    if (!spec?.id || record.mode !== 'chat' || blocked.has(spec.id) || Date.parse(record.deprecation_date) <= now
      || (requireTools && record.capabilities?.supports_function_calling !== true) || !Number.isFinite(priceOf(record))) return null;
    let route;
    try { route = resolveProviderRoute(record, config, env); } catch { return null; }
    if (route.requiresApiKey) {
      const { input_per_1m_tokens: input, output_per_1m_tokens: output } = record.pricing;
      return spec.key_env && env[spec.key_env] && input > 0 && output > 0 ? record : null;
    }
    if (route.kind !== 'openai-compatible' || !route.baseURL) return null;
    if (!local.has(route.baseURL)) local.set(route.baseURL, localModels(route.baseURL, fetchImpl, signal));
    const installed = await local.get(route.baseURL);
    // Ollama accepts an untagged name for its :latest tag.
    const latest = spec.provider === 'ollama' && !route.modelId.split('/').at(-1).includes(':') && installed.includes(`${route.modelId}:latest`);
    return installed.includes(route.modelId) || latest ? record : null;
  }));
  signal?.throwIfAborted();
  const providers = new Map();
  for (const record of candidates.filter(Boolean).sort(byPriority)) {
    const { provider, id } = record.miniplayer;
    if (!providers.has(provider)) providers.set(provider, { record, selector: id });
  }
  return [...providers.values()];
}
