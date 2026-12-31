import { setTimeout as sleep } from 'node:timers/promises';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, jsonSchema, tool } from 'ai';

import { MiniplayerError } from './errors.js';
import { resolveRequestTimeoutMs } from './config.js';
import { generateMock, isMockRecord } from './mock.js';

// ---- catalog routes (lmprice's `miniplayer` column) --------------------------------------------
// A record carrying `miniplayer: {id, provider, model, sdk, base_url, key_env}` is routed from that
// field alone: no provider knowledge is hardcoded here, and a record without the field has no route.

const SDK_FACTORIES = {
  anthropic: createAnthropic,
  openai: createOpenAI,
  google: createGoogleGenerativeAI,
};
const isModelPath = (model) => model.split('/').every((part) => /^\S+$/.test(part) && part !== '.' && part !== '..');

// ---- llmproxy: one app key in front of several providers ----------------------------------------
// `llmproxy/<provider>/<model>` sends `<provider>/<model>` through a proxy that serves each
// provider's own API under its own path. The address comes from LLMPROXY_URL (or
// provider.llmproxy.baseURL) and the key from LLMPROXY_KEY (or provider.llmproxy.apiKey) only:
// a provider's own key must never be sent to the proxy.
export const PROXY_PROVIDER = 'llmproxy';
export const PROXY_URL_ENV = 'LLMPROXY_URL';
export const PROXY_KEY_ENV = 'LLMPROXY_KEY';
const PROXY_ROUTES = {
  openai: { path: 'openai/v1', sdk: 'openai' },
  anthropic: { path: 'anthropic/v1', sdk: 'anthropic' },
  'ollama-cloud': { path: 'ollama/v1', sdk: 'openai-compatible' },
  deepseek: { path: 'deepseek/v1', sdk: 'openai-compatible' },
  openrouter: { path: 'openrouter/v1', sdk: 'openai-compatible' },
  gemini: { path: 'gemini/v1beta', sdk: 'google' },
};

/** The record for `llmproxy/<provider>/<model>`, with the direct model's catalog facts when listed. */
export function createProxyRecord(selector, records = []) {
  if (!selector.startsWith(`${PROXY_PROVIDER}/`)) return null;
  const direct = selector.slice(PROXY_PROVIDER.length + 1);
  const separator = direct.indexOf('/');
  const upstream = direct.slice(0, Math.max(separator, 0));
  const model = direct.slice(separator + 1);
  if (!Object.hasOwn(PROXY_ROUTES, upstream) || !isModelPath(model)) {
    throw new MiniplayerError(
      `Invalid proxy model "${selector}": use ${PROXY_PROVIDER}/<provider>/<model> with one of ${Object.keys(PROXY_ROUTES).join(', ')}`,
    );
  }
  const listed = records.find((record) => record?.miniplayer?.id === direct);
  return {
    source: 'litellm',
    mode: 'chat',
    gateway_id: null,
    canonical_slug: null,
    ...listed,
    record_id: `direct:${selector}`,
    provider: PROXY_PROVIDER,
    vendor_model_id: model,
    source_model_id: selector,
    miniplayer: {
      id: selector, provider: PROXY_PROVIDER, upstream, model, sdk: PROXY_ROUTES[upstream].sdk, base_url: null, key_env: PROXY_KEY_ENV,
    },
  };
}

const nonemptyString = (value) => typeof value === 'string' && value.length > 0;

export function hasProxyCredentials(config = {}, env = process.env) {
  const settings = providerConfig(config, PROXY_PROVIDER);
  return (nonemptyString(env[PROXY_URL_ENV]) || nonemptyString(settings.baseURL))
    && (nonemptyString(env[PROXY_KEY_ENV]) || nonemptyString(settings.apiKey));
}

function proxyRoute(route, config, env) {
  if (!Object.hasOwn(PROXY_ROUTES, route.upstream) || route.base_url !== null || route.key_env !== PROXY_KEY_ENV) {
    throw new MiniplayerError(`Catalog route for "${route.id ?? PROXY_PROVIDER}" cannot use ${PROXY_PROVIDER} credentials`);
  }
  const settings = providerConfig(config, PROXY_PROVIDER);
  const address = env[PROXY_URL_ENV] || settings.baseURL;
  if (!address) {
    throw new MiniplayerError(`Missing proxy address for ${route.id}: export ${PROXY_URL_ENV}=https://... (or set provider.${PROXY_PROVIDER}.baseURL in the config)`);
  }
  return {
    kind: route.sdk === 'openai-compatible' ? 'openai-compatible' : 'native',
    ...(route.sdk === 'openai-compatible' ? {} : { create: SDK_FACTORIES[route.sdk] }),
    name: PROXY_PROVIDER,
    baseURL: `${address.replace(/\/+$/, '')}/${PROXY_ROUTES[route.upstream].path}`,
    apiKey: env[PROXY_KEY_ENV] || settings.apiKey,
    envKey: PROXY_KEY_ENV,
    requiresApiKey: true,
    modelId: route.model,
  };
}

function catalogRoute(record, config, env) {
  const route = record.miniplayer;
  const label = route.id ?? record.record_id;
  if (route.provider === PROXY_PROVIDER || route.key_env === PROXY_KEY_ENV) {
    throw new MiniplayerError(`Catalog route for "${label}" cannot use ${PROXY_PROVIDER} credentials`);
  }
  if (route.sdk !== 'openai-compatible' && !SDK_FACTORIES[route.sdk]) {
    throw new MiniplayerError(`Unsupported sdk "${route.sdk}" for model "${label}"`);
  }
  if (typeof route.model !== 'string' || route.model.length === 0) {
    throw new MiniplayerError(`Catalog route for "${label}" has no model`);
  }
  const settings = providerConfig(config, route.provider);
  // ollama: OLLAMA_HOST (host + /v1) replaces the catalog's default local address.
  const hostOverride = route.provider === 'ollama' && env.OLLAMA_HOST
    ? `${env.OLLAMA_HOST.replace(/\/+$/, '')}/v1`
    : undefined;
  const keyless = route.key_env === null || route.key_env === undefined;
  return {
    kind: route.sdk === 'openai-compatible' ? 'openai-compatible' : 'native',
    ...(route.sdk === 'openai-compatible' ? {} : { create: SDK_FACTORIES[route.sdk] }),
    name: route.provider,
    baseURL: settings.baseURL || hostOverride || route.base_url || undefined,
    apiKey: keyless ? undefined : env[route.key_env] || settings.apiKey,
    envKey: keyless ? undefined : route.key_env,
    requiresApiKey: !keyless,
    modelId: route.model,
  };
}

/** One route per provider, from the catalog's `miniplayer` routes. */
export function knownProviderRoutes(records = []) {
  const routes = new Map();
  for (const record of records) {
    const route = record?.miniplayer;
    if (!route?.provider || route.provider === PROXY_PROVIDER || route.key_env === PROXY_KEY_ENV || routes.has(route.provider)) continue;
    routes.set(route.provider, {
      provider: route.provider, sdk: route.sdk, base_url: route.base_url ?? null, key_env: route.key_env ?? null,
    });
  }
  return routes;
}

/** `<provider>/<any-model>` for a provider the catalog routes (even a model it does not list). */
export function createRoutedPassthroughRecord(selector, records = []) {
  const separator = selector.indexOf('/');
  if (separator <= 0 || separator === selector.length - 1) return null;
  const provider = selector.slice(0, separator);
  const model = selector.slice(separator + 1);
  const route = knownProviderRoutes(records).get(provider);
  if (!route || !isModelPath(model)) return null;
  return {
    record_id: `direct:${selector}`,
    source: provider === 'openrouter' ? 'openrouter' : 'litellm',
    provider,
    mode: 'chat',
    gateway_id: null,
    vendor_model_id: model,
    source_model_id: selector,
    canonical_slug: null,
    miniplayer: {
      id: selector,
      provider,
      model,
      sdk: route.sdk,
      base_url: route.base_url,
      key_env: route.key_env,
    },
  };
}

function providerConfig(config, name) {
  return config.provider?.[name] ?? {};
}

export function resolveProviderRoute(record, config = {}, env = process.env) {
  if (!record.miniplayer) throw new MiniplayerError(`Catalog record "${record.record_id}" has no miniplayer route`);
  return record.miniplayer.provider === PROXY_PROVIDER
    ? proxyRoute(record.miniplayer, config, env)
    : catalogRoute(record, config, env);
}

export function hasProviderCredential(record, config = {}, env = process.env) {
  const route = resolveProviderRoute(record, config, env);
  return route.requiresApiKey === false || Boolean(route.apiKey);
}

/** An API that redirects would take the key along to another host, so a redirect is an error. */
const fetchWithoutRedirect = (input, init) => globalThis.fetch(input, { ...init, redirect: 'error' });

export function createModel(record, config = {}, env = process.env) {
  const route = resolveProviderRoute(record, config, env);
  if (route.requiresApiKey !== false && !route.apiKey) {
    // The env var to export, never a key value; the config key is a discouraged fallback.
    throw new MiniplayerError(`Missing API key for ${route.name}: export ${route.envKey}=... (or set provider.${route.name}.apiKey in the config; discouraged)`);
  }

  if (route.kind === 'openai-compatible') {
    const provider = createOpenAICompatible({
      name: route.name,
      baseURL: route.baseURL,
      fetch: fetchWithoutRedirect,
      ...(route.apiKey ? { apiKey: route.apiKey } : {}),
    });
    return provider(route.modelId);
  }

  const options = { fetch: fetchWithoutRedirect, ...(route.apiKey ? { apiKey: route.apiKey } : {}) };
  if (route.baseURL) options.baseURL = route.baseURL;
  return route.create(options)(route.modelId);
}

/**
 * Anthropic caches a prompt only up to a mark in the request. Marking the last message lets the next step read all before
 * it from the cache. A single prompt without tools has no next step, and writing the cache costs extra.
 */
function markForCache(messages, tools) {
  if (!messages?.length || (!tools.length && messages.length === 1)) return messages;
  const last = messages.at(-1);
  const anthropic = { ...last.providerOptions?.anthropic, cacheControl: { type: 'ephemeral' } };
  return [...messages.slice(0, -1), { ...last, providerOptions: { ...last.providerOptions, anthropic } }];
}

const RETRY_WINDOW_MS = 60_000;

function retryAfterMs(value, now) {
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function withResponseMessage(error) {
  if (!(error instanceof Error) || typeof error.responseBody !== 'string' || (error.data !== undefined && error.message)) {
    return error;
  }
  const body = error.responseBody.trim();
  if (!body) return error;
  let detail;
  try {
    const parsed = JSON.parse(body);
    detail = [parsed?.error?.message, parsed?.error, parsed?.message, parsed?.detail]
      .find((value) => typeof value === 'string' && value.trim());
  } catch {
    if (!body.startsWith('<')) detail = body.split(/\r?\n/, 1)[0].slice(0, 500);
  }
  if (detail) error.message = detail.trim();
  else if (!error.message && Number.isInteger(error.statusCode)) error.message = `HTTP ${error.statusCode}`;
  return error;
}

async function requestWithBackoff(request, { signal, deadlineSignal, failoverOnRateLimit, retryClock }) {
  const { now, wait } = retryClock;
  let until;
  let backoff = 1000;
  while (true) {
    signal.throwIfAborted();
    try { return await request(); } catch (rawError) {
      const error = withResponseMessage(rawError);
      signal.throwIfAborted();
      const status = error?.statusCode;
      if (status !== 503 && status !== 529 && (status !== 429 || failoverOnRateLimit)) throw error;
      const at = now();
      until ??= at + RETRY_WINDOW_MS;
      const delay = Math.max(250, retryAfterMs(error.responseHeaders?.['retry-after'], at) ?? backoff);
      if (at + delay > until) throw error;
      try {
        await wait(delay, undefined, { signal });
      } catch (waitError) {
        if (deadlineSignal?.aborted && signal.reason === deadlineSignal.reason) {
          throw new MiniplayerError(status === 429
            ? 'Request timed out while waiting for the rate limit.'
            : 'Request timed out while waiting for the provider to recover from overload.');
        }
        throw waitError;
      }
      if (now() > until) throw error;
      backoff = Math.min(backoff * 2, 10_000);
    }
  }
}

/**
 * One model step. Returns the AI SDK result, or a value of the same shape from a mock. `tools` are definitions
 * without a way to run them: the agent loop validates and executes every call itself.
 */
export async function generateStep({
  record, config, env = process.env, prompt, messages, system, tools = [], signal, timeoutMs, failoverOnRateLimit = false,
  generateText: callGenerateText = generateText, retryClock = { now: Date.now, wait: sleep },
}) {
  if (isMockRecord(record)) return generateMock({ record, prompt, messages, system, signal });
  const deadline = timeoutMs ?? resolveRequestTimeoutMs(config, env);
  const deadlineSignal = deadline > 0 ? AbortSignal.timeout(deadline) : undefined;
  const signals = [signal, deadlineSignal].filter(Boolean);
  const controller = new AbortController();
  const listeners = signals.map(source => {
    const abort = () => controller.abort(source.reason);
    if (source.aborted) abort();
    else source.addEventListener('abort', abort, { once: true });
    return () => source.removeEventListener('abort', abort);
  });
  try {
    controller.signal.throwIfAborted();
    const options = {
      model: createModel(record, config, env),
      // The SDK also retries ambiguous transport failures. Only retry explicit overload responses here.
      maxRetries: 0,
      messages: record.miniplayer.sdk === 'anthropic' ? markForCache(messages, tools) : messages,
      ...(system !== undefined ? { system } : {}),
      ...(tools.length ? { tools: Object.fromEntries(tools.map(({ name, description, parameters }) => [name, tool({ description, inputSchema: jsonSchema(parameters) })])) } : {}),
      // Without stored responses the SDK sends full items and encrypted reasoning, which never expire.
      ...(record.miniplayer.sdk === 'openai' ? { providerOptions: { openai: { store: false } } } : {}),
      // Anthropic requires a limit, and the SDK only knows the one of models older than itself.
      ...(record.miniplayer.sdk === 'anthropic' && record.context_window?.output_tokens ? { maxOutputTokens: record.context_window.output_tokens } : {}),
      abortSignal: controller.signal,
    };
    const result = await requestWithBackoff(() => callGenerateText(options), {
      signal: controller.signal, deadlineSignal, failoverOnRateLimit, retryClock,
    });
    // Explicit cancellation is never a successful result, even if a backend ignored it.
    signal?.throwIfAborted();
    return result;
  } finally { for (const remove of listeners) remove(); }
}
