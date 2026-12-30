import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, jsonSchema, stepCountIs, tool } from 'ai';

import { MiniplayerError } from './errors.js';
import { resolveRequestTimeoutMs } from './config.js';
import { generateMock, isMockRecord } from './mock.js';
import { createExternalTools } from './external-tools.js';

function usageConvention(record) {
  if (!record?.miniplayer) return 'unknown';
  return record.miniplayer.sdk === 'anthropic' ? 'input-excludes-cache' : 'input-includes-cache';
}

// Direct APIs that bill no separate cache-write bucket (caching is automatic and writes are free).
const NO_CACHE_WRITE_PROVIDERS = new Set(['openai', 'deepseek']);
function cacheWriteTokens(record, providerMetadata) {
  const native = providerMetadata?.anthropic?.cacheCreationInputTokens;
  if (Number.isFinite(native)) return { cacheWriteInputTokens: native };
  return NO_CACHE_WRITE_PROVIDERS.has(record?.miniplayer?.provider) ? { cacheWriteInputTokens: 0 } : {};
}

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
const PROXY_ROUTES = {
  openai: { path: 'openai/v1', sdk: 'openai' },
  anthropic: { path: 'anthropic/v1', sdk: 'anthropic' },
  'ollama-cloud': { path: 'ollama/v1', sdk: 'openai-compatible' },
  deepseek: { path: 'deepseek/v1', sdk: 'openai-compatible' },
  openrouter: { path: 'openrouter/v1', sdk: 'openai-compatible' },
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
      id: selector, provider: PROXY_PROVIDER, upstream, model, sdk: PROXY_ROUTES[upstream].sdk, base_url: null, key_env: 'LLMPROXY_KEY',
    },
  };
}

function proxyRoute(route, config, env) {
  const settings = providerConfig(config, PROXY_PROVIDER);
  const address = env.LLMPROXY_URL || settings.baseURL;
  if (!address) {
    throw new MiniplayerError(`Missing proxy address for ${route.id}: export LLMPROXY_URL=https://... (or set provider.${PROXY_PROVIDER}.baseURL in the config)`);
  }
  return {
    kind: route.sdk === 'openai-compatible' ? 'openai-compatible' : 'native',
    ...(route.sdk === 'openai-compatible' ? {} : { create: SDK_FACTORIES[route.sdk] }),
    name: PROXY_PROVIDER,
    baseURL: `${address.replace(/\/+$/, '')}/${PROXY_ROUTES[route.upstream].path}`,
    apiKey: env.LLMPROXY_KEY || settings.apiKey,
    envKey: 'LLMPROXY_KEY',
    requiresApiKey: true,
    modelId: route.model,
  };
}

function catalogRoute(record, config, env) {
  const route = record.miniplayer;
  const label = route.id ?? record.record_id;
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
    if (!route?.provider || routes.has(route.provider)) continue;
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
      ...(route.apiKey ? { apiKey: route.apiKey } : {}),
    });
    return provider(route.modelId);
  }

  const options = route.apiKey ? { apiKey: route.apiKey } : {};
  if (route.baseURL) options.baseURL = route.baseURL;
  return route.create(options)(route.modelId);
}

export async function generateOneShot({
  record,
  config,
  prompt,
  messages,
  system,
  signal,
  timeoutMs,
  cwd,
  tools,
  onToolEvent,
  env = process.env,
  generateText: callGenerateText = generateText,
  onResult,
  warn,
}) {
  if (isMockRecord(record)) return generateMock({ record, prompt, signal, onResult });
  const deadline = timeoutMs ?? resolveRequestTimeoutMs(config, env);
  const signals = [signal, deadline > 0 ? AbortSignal.timeout(deadline) : undefined].filter(Boolean);
  const controller = new AbortController();
  const listeners = signals.map(source => {
    const abort = () => controller.abort(source.reason);
    if (source.aborted) abort();
    else source.addEventListener('abort', abort, { once: true });
    return () => source.removeEventListener('abort', abort);
  });
  try {
    controller.signal.throwIfAborted();
    const model = createModel(record, config, env);
    const toolSet = tools !== undefined ? tools : Object.fromEntries(createExternalTools(config?.tools).map((definition) => [definition.name, tool({
      description: definition.description,
      inputSchema: jsonSchema(definition.parameters),
      execute: async (input, { toolCallId }) => {
        const event = { toolName: definition.name, toolCallId, input };
        onToolEvent?.({ type: 'tool_call', ...event });
        const { content: [{ text }], isError } = await definition.execute(input, { cwd, env, signal: controller.signal });
        onToolEvent?.({ type: 'tool_result', ...event, result: text, status: isError ? 'failed' : 'completed' });
        return text;
      },
    })]));
    const hasTools = Boolean(toolSet && Object.keys(toolSet).length > 0);
    if (hasTools && record?.capabilities?.supports_function_calling === false) {
      const modelName = record.vendor_model_id || record.source_model_id || record.record_id;
      const msg = `model "${modelName}" does not support tool calling in catalog metadata; configured tools may fail`;
      if (warn) warn(msg);
      else try { process.stderr.write(`warning: ${msg}\n`); } catch {}
    }
    const result = await callGenerateText({
      model, ...(messages !== undefined ? { messages } : { prompt }),
      ...(system !== undefined ? { system } : {}),
      abortSignal: controller.signal,
      ...(hasTools ? { tools: toolSet, stopWhen: stepCountIs(32), maxRetries: 0,
        onStepFinish: step => onToolEvent?.({ type: 'step_finish', step, record,
          usageConvention: usageConvention(record),
          ...(Number.isFinite(step?.providerMetadata?.anthropic?.cacheCreationInputTokens)
            ? { cacheWriteInputTokens: step.providerMetadata.anthropic.cacheCreationInputTokens } : {}) }) } : {}),
    });
    if (hasTools) {
      const lastStep = result.steps?.at(-1);
      if (lastStep?.toolCalls?.length) {
        throw new MiniplayerError('Tool-call step limit reached before the model produced a final answer');
      }
    }
    onResult?.({ result, record, usageConvention: usageConvention(record),
      ...(Array.isArray(result.response?.messages) ? { messages: result.response.messages } : {}),
      ...cacheWriteTokens(record, result.providerMetadata) });
    // Explicit cancellation is never a successful result, even if a backend ignored it.
    signal?.throwIfAborted();
    return result.text;
  } finally { for (const remove of listeners) remove(); }
}
