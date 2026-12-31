import { blockedModelIds } from './catalog.js';
import {
  createProxyRecord, createRoutedPassthroughRecord, hasProxyCredentials, PROXY_PROVIDER, resolveProviderRoute,
} from './providers.js';

const priceOf = (record) => {
  const { input_per_1m_tokens: input, output_per_1m_tokens: output } = record.pricing ?? {};
  return Number.isFinite(input) && Number.isFinite(output) ? input + output : Infinity;
};
const isDefault = record => record.miniplayer?.default === true;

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

function proxyDefaultRecord(record) {
  try {
    return createProxyRecord(`${PROXY_PROVIDER}/${record.miniplayer.id}`, [record]);
  } catch {
    return null;
  }
}

/** Use lmprice defaults (directly or through llmproxy), except for a local server with a single installed model. */
export async function catalogPool(records, { config = {}, env = process.env, fetchImpl = globalThis.fetch, signal, requireTools = true } = {}) {
  signal?.throwIfAborted();
  if (!records.some(isDefault)) return [];
  const blocked = blockedModelIds(records);
  const usable = record => !blocked.has(record.miniplayer.id)
    && !(requireTools && record.capabilities?.supports_function_calling === false);
  const proxyReady = hasProxyCredentials(config, env);
  const envCandidates = [];
  const configCandidates = [];
  const proxied = [];
  const locals = new Map();
  const listed = new Map();
  for (const record of records) {
    const spec = record.miniplayer;
    if (!spec?.id) continue;
    listed.set(spec.id, record);
    let route;
    try { route = resolveProviderRoute(record, config, env); } catch { continue; }
    if (route.requiresApiKey) {
      if (!isDefault(record) || !usable(record)) continue;
      if (route.envKey && env[route.envKey]) envCandidates.push(record);
      else if (route.apiKey) configCandidates.push(record);
      else if (proxyReady) {
        const proxyRecord = proxyDefaultRecord(record);
        if (proxyRecord) proxied.push(proxyRecord);
      }
    } else if (route.kind === 'openai-compatible' && route.baseURL && (!locals.has(spec.provider) || isDefault(record))) {
      locals.set(spec.provider, { record, route });
    }
  }
  const probes = new Map();
  const local = await Promise.all([...locals].map(async ([provider, { record, route }]) => {
    if (!probes.has(route.baseURL)) probes.set(route.baseURL, localModels(route.baseURL, fetchImpl, signal));
    const installed = [...new Set(await probes.get(route.baseURL))];
    // Ollama accepts an untagged name for its :latest tag.
    const latest = provider === 'ollama' && !route.modelId.split('/').at(-1).includes(':')
      && !blocked.has(`${provider}/${route.modelId}:latest`) && installed.includes(`${route.modelId}:latest`);
    if (isDefault(record) && usable(record) && (installed.includes(route.modelId) || latest)) return record;
    if (installed.length !== 1) return null;
    const id = `${provider}/${installed[0]}`;
    const untagged = provider === 'ollama' && id.endsWith(':latest') ? id.slice(0, -7) : id;
    if (blocked.has(id) || blocked.has(untagged)) return null;
    // Use the exact name and endpoint reported by the probe, keeping any catalog capabilities.
    const passthrough = createRoutedPassthroughRecord(id, [record]);
    const singleton = listed.get(id) ?? listed.get(untagged) ?? passthrough;
    return passthrough && usable(singleton) ? { ...singleton, miniplayer: passthrough.miniplayer } : null;
  }));
  signal?.throwIfAborted();
  const ownKeyed = envCandidates.length ? envCandidates : configCandidates;
  const direct = [...ownKeyed, ...local.filter(Boolean)];
  return (direct.length ? direct : proxied).sort((a, b) => priceOf(a) - priceOf(b))
    .map(record => ({ record, selector: record.miniplayer.id }));
}
