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

/** Dead-connection guard: wait up to 5 minutes for response headers (first byte); no total limit once headers arrive. */
export const FIRST_BYTE_TIMEOUT_MS = 300_000;

function anySignal(signals) {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals);
  const combined = new AbortController();
  for (const s of signals) {
    if (s.aborted) { combined.abort(s.reason); return combined.signal; }
    s.addEventListener('abort', () => combined.abort(s.reason), { once: true });
  }
  return combined.signal;
}

/** An API that redirects would take the key along to another host, so a redirect is an error. */
export function createFetch({ fetchImpl = globalThis.fetch, firstByteTimeoutMs = FIRST_BYTE_TIMEOUT_MS } = {}) {
  return async (input, init = {}) => {
    if (!(firstByteTimeoutMs > 0)) return fetchImpl(input, { ...init, redirect: 'error' });
    const firstByte = new AbortController();
    const outer = init.signal;
    const signal = outer ? anySignal([outer, firstByte.signal]) : firstByte.signal;
    const timer = setTimeout(() => {
      const wait = firstByteTimeoutMs >= 1000 ? `${Math.round(firstByteTimeoutMs / 1000)}s` : `${firstByteTimeoutMs}ms`;
      const error = new Error(`No response received from provider within ${wait}`);
      error.code = 'UND_ERR_HEADERS_TIMEOUT';
      firstByte.abort(error);
    }, firstByteTimeoutMs);
    timer.unref?.();
    try {
      return await fetchImpl(input, { ...init, redirect: 'error', signal });
    } catch (error) {
      if (firstByte.signal.aborted && !outer?.aborted) throw firstByte.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createModel(record, config = {}, env = process.env, { fetch: fetchImpl, firstByteTimeoutMs } = {}) {
  const route = resolveProviderRoute(record, config, env);
  if (route.requiresApiKey !== false && !route.apiKey) {
    // The env var to export, never a key value; the config key is a discouraged fallback.
    throw new MiniplayerError(`Missing API key for ${route.name}: export ${route.envKey}=... (or set provider.${route.name}.apiKey in the config; discouraged)`);
  }
  const fetch = createFetch({ fetchImpl, firstByteTimeoutMs });

  if (route.kind === 'openai-compatible') {
    const provider = createOpenAICompatible({
      name: route.name,
      baseURL: route.baseURL,
      fetch,
      ...(route.apiKey ? { apiKey: route.apiKey } : {}),
    });
    return provider(route.modelId);
  }

  const options = { fetch, ...(route.apiKey ? { apiKey: route.apiKey } : {}) };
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
const TRY_AGAIN_WINDOW_MS = 120_000;
const MAX_TRY_AGAIN_MS = 60_000;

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

/** Parse a wait duration from a rate-limit error message ("try again in 3.7s", "1m20s", "7h12m0s", "450ms", "a minute"). */
export function tryAgainMs(text) {
  if (typeof text !== 'string' || !text) return undefined;
  if (/\b(?:try\s+again|retry)\s+(?:in|after)\s+(?:a|one)\s+minute\b/i.test(text)) return 60_000;
  const hms = /\b(?:try\s+again|retry)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*h(?:(?:ou)?rs?)?(?:\s*(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?)?(?:\s*(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?)?\b/i.exec(text);
  if (hms) return Math.ceil((Number(hms[1]) * 3600 + Number(hms[2] ?? 0) * 60 + Number(hms[3] ?? 0)) * 1000);
  const minSec = /\b(?:try\s+again|retry)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*m(?:in(?:ute)?s?)?(?:\s*(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?)?\b/i.exec(text);
  if (minSec) return Math.ceil((Number(minSec[1]) * 60 + Number(minSec[2] ?? 0)) * 1000);
  const ms = /\b(?:try\s+again|retry)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(?:ms|milliseconds?)\b/i.exec(text);
  if (ms) return Math.ceil(Number(ms[1]));
  const sec = /\b(?:try\s+again|retry)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?\b/i.exec(text);
  if (sec) return Math.ceil(Number(sec[1]) * 1000);
  return undefined;
}

const parseTokenCount = (raw) => {
  if (!raw) return undefined;
  const value = Number(raw.replaceAll(',', ''));
  return Number.isFinite(value) && value > 0 ? value : undefined;
};

/** Inspect a 429 error for tokens-per-minute details, wait hint, and whether one request alone exceeds the limit. */
export function parseRateLimitError(error, estimatedTokens) {
  const text = typeof error === 'string'
    ? error
    : [error?.message, error?.responseBody].filter((part) => typeof part === 'string').join('\n');
  const retryMs = tryAgainMs(text);
  const isTpm = /\btokens?\s*(?:\/|\s+per\s+)\s*min(?:ute)?\b|\bTPM\b/i.test(text);
  let limit;
  let requested;
  if (isTpm) {
    limit = parseTokenCount(/\blimit[:=\s]+([\d,]+)(?:\s*tokens?)?\b/i.exec(text)?.[1])
      ?? parseTokenCount(/\b([\d,]+)\s+(?:input\s+|prompt\s+)?tokens?\s*(?:\/|\s+per\s+)\s*min(?:ute)?\b/i.exec(text)?.[1]);
    requested = parseTokenCount(/\brequested[:=\s]+([\d,]+)(?:\s*tokens?)?\b/i.exec(text)?.[1])
      ?? parseTokenCount(/\brequest(?:ed)?\s+(?:of\s+|size\s+)?([\d,]+)\s+(?:input\s+|prompt\s+)?tokens?\b/i.exec(text)?.[1]);
  }
  const requestExceedsLimit = Boolean(isTpm && (
    (limit !== undefined && requested !== undefined && requested > limit)
    || (limit !== undefined && requested === undefined && Number.isFinite(estimatedTokens) && estimatedTokens > limit)
    || (limit === undefined && /\brequest\s+too\s+large\b/i.test(text))
  ));
  return { isTpm, limit, requested, retryMs, requestExceedsLimit };
}

async function requestWithBackoff(request, {
  signal, deadlineSignal, failoverOnRateLimit, retryClock, onRetry, estimatedTokens,
}) {
  const { now, wait } = retryClock;
  let startedAt;
  let windowMs = RETRY_WINDOW_MS;
  let backoff = 1000;
  let attempts = 0;
  while (true) {
    signal.throwIfAborted();
    try { return await request(); } catch (rawError) {
      const error = withResponseMessage(rawError);
      signal.throwIfAborted();
      const status = error?.statusCode;
      if (status !== 503 && status !== 529 && (status !== 429 || failoverOnRateLimit)) throw error;
      const rateLimit = status === 429 ? parseRateLimitError(error, estimatedTokens) : null;
      if (rateLimit?.requestExceedsLimit) throw error;
      const at = now();
      startedAt ??= at;
      const headerDelay = retryAfterMs(error.responseHeaders?.['retry-after'], at);
      if (headerDelay === undefined && rateLimit?.retryMs !== undefined) {
        if (rateLimit.retryMs > MAX_TRY_AGAIN_MS) throw error;
        windowMs = Math.max(windowMs, TRY_AGAIN_WINDOW_MS);
      }
      attempts += 1;
      const bodyDelay = rateLimit?.retryMs === undefined
        ? undefined
        : (attempts > 3 ? Math.max(rateLimit.retryMs, backoff) : rateLimit.retryMs);
      const delay = Math.max(250, headerDelay ?? bodyDelay ?? backoff);
      if (at + delay > startedAt + windowMs) throw error;
      if (status === 429) onRetry?.({ status, delayMs: delay, rateLimit });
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
      backoff = Math.min(backoff * 2, 10_000);
    }
  }
}

/**
 * One model step. Returns the AI SDK result, or a value of the same shape from a mock. `tools` are definitions
 * without a way to run them: the agent loop validates and executes every call itself.
 */
export async function generateStep({
  record, config, env = process.env, prompt, messages, system, tools = [], signal, timeoutMs, firstByteTimeoutMs,
  failoverOnRateLimit = false, onRetry, estimatedTokens, generateText: callGenerateText = generateText,
  retryClock = { now: Date.now, wait: sleep },
}) {
  if (isMockRecord(record)) return generateMock({ record, prompt, messages, system, signal });
  const deadline = timeoutMs ?? resolveRequestTimeoutMs(config, env);
  const firstByte = firstByteTimeoutMs ?? (deadline > 0 ? Math.max(FIRST_BYTE_TIMEOUT_MS, deadline) : FIRST_BYTE_TIMEOUT_MS);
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
      model: createModel(record, config, env, { firstByteTimeoutMs: firstByte }),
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
      signal: controller.signal, deadlineSignal, failoverOnRateLimit, retryClock, onRetry, estimatedTokens,
    });
    // Explicit cancellation is never a successful result, even if a backend ignored it.
    signal?.throwIfAborted();
    return result;
  } finally { for (const remove of listeners) remove(); }
}
