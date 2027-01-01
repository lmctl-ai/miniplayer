import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable, Transform } from 'node:stream';
import tls from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import zlib from 'node:zlib';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { jsonSchema, streamText, tool } from 'ai';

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

/** TCP/TLS connect timeout: dead connection fails over to the next pool model. */
export const CONNECT_TIMEOUT_MS = 30_000;
/** Silence limit once an SSE stream has begun sending bytes (reset on every raw byte, including keep-alives). */
export const STREAM_IDLE_TIMEOUT_MS = 600_000;

const stripBrackets = (host) => host.replace(/^\[|\]$/g, '');

function matchesNoProxy(targetUrl, noProxy) {
  if (typeof noProxy !== 'string' || !noProxy.trim()) return false;
  const targetHost = stripBrackets(targetUrl.hostname.toLowerCase()).replace(/\.$/, '');
  const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  const targetIsIp = net.isIP(targetHost) !== 0;

  for (const rawEntry of noProxy.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryHost;
    let entryPort = '';
    if (entry.startsWith('[')) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
      if (!match) continue;
      entryHost = match[1];
      entryPort = match[2] ?? '';
    } else {
      const firstColon = entry.indexOf(':');
      if (firstColon !== -1 && firstColon === entry.lastIndexOf(':')) {
        entryHost = entry.slice(0, firstColon);
        entryPort = entry.slice(firstColon + 1);
      } else {
        entryHost = entry;
      }
    }
    if (entryPort && entryPort !== targetPort) continue;
    const bare = entryHost.replace(/^\*?\./, '').replace(/\.$/, '');
    if (!bare) continue;
    if (targetHost === bare || (!targetIsIp && targetHost.endsWith(`.${bare}`))) return true;
  }
  return false;
}

/** Resolve the HTTP(S) proxy URL for `targetUrl` from `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` (lowercase first). */
export function resolveProxyUrl(targetUrl, env = process.env) {
  if (!env) return null;
  if (matchesNoProxy(targetUrl, env.no_proxy || env.NO_PROXY)) return null;
  const raw = (targetUrl.protocol === 'https:'
    ? (env.https_proxy || env.HTTPS_PROXY)
    : (env.http_proxy || env.HTTP_PROXY))?.trim();
  if (!raw) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`;
  const proxyUrl = new URL(withScheme);
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
    throw new TypeError(`Unsupported proxy protocol: ${proxyUrl.protocol}`);
  }
  return proxyUrl;
}

function proxyAuthorization(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(credentials).toString('base64')}`;
}

async function readBodyBytes(body) {
  if (body == null) return null;
  if (typeof body === 'string') return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  const chunks = [];
  for await (const chunk of body) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/**
 * Streaming HTTP/HTTPS fetch over node:http(s), bypassing undici/Bun fixed 300s/360s headers and body timeouts.
 * Honors HTTP_PROXY, HTTPS_PROXY, and NO_PROXY across Node and Bun. Refuses redirects so API keys are never
 * forwarded to another host. Pre-headers and pre-first-body-byte thinking have no timeout; once an SSE stream
 * begins delivering bytes, prolonged silence aborts with STREAM_IDLE_TIMEOUT.
 */
export function createFetch({
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
  env = process.env,
  tlsOptions,
} = {}) {
  return async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const isHttps = url.protocol === 'https:';
    if (!isHttps && url.protocol !== 'http:') throw new TypeError(`Unsupported protocol: ${url.protocol}`);
    const proxyUrl = resolveProxyUrl(url, env);
    const isRequest = typeof input === 'object' && input !== null && !(input instanceof URL);
    const method = init.method ?? (isRequest ? input.method : undefined) ?? 'GET';
    const signal = init.signal ?? (isRequest ? input.signal : undefined);
    if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');

    const headers = {};
    const rawHeaders = init.headers ?? (isRequest ? input.headers : undefined);
    if (rawHeaders) {
      for (const [key, value] of new Headers(rawHeaders)) headers[key] = value;
    }
    const body = await readBodyBytes(init.body ?? (isRequest ? input.body : undefined));
    if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
    if (body !== null && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(body.length);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const streams = [];
      let req = null;
      let tunnelSocket = null;
      let tlsSocket = null;
      let connectTimer = null;
      let idleTimer = null;

      const clearConnect = () => { if (connectTimer) clearTimeout(connectTimer); connectTimer = null; };
      const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = null; };
      const cleanup = () => {
        clearConnect();
        clearIdle();
        signal?.removeEventListener('abort', onAbort);
      };
      const destroyStreams = (err) => {
        for (let i = streams.length - 1; i >= 0; i -= 1) {
          if (!streams[i].destroyed) streams[i].destroy(err);
        }
      };
      const destroyTransport = (err) => {
        destroyStreams(err);
        if (req && !req.destroyed) req.destroy(err);
        if (tlsSocket && !tlsSocket.destroyed) tlsSocket.destroy(err);
        if (tunnelSocket && !tunnelSocket.destroyed) tunnelSocket.destroy(err);
      };
      const fail = (error) => {
        cleanup();
        if (!settled) { settled = true; reject(error); }
      };
      const onAbort = () => {
        const reason = signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
        cleanup();
        destroyTransport(reason);
        if (!settled) { settled = true; reject(reason); }
      };

      const onResponse = (res) => {
        clearConnect();
        streams.push(res);
        const status = res.statusCode ?? 200;
        if (status >= 300 && status < 400 && res.headers.location) {
          destroyTransport();
          fail(new TypeError('Redirect is not allowed'));
          return;
        }

        const resHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) for (const item of value) resHeaders.append(key, item);
          else if (value !== undefined) resHeaders.set(key, value);
        }

        const isStream = String(res.headers['content-type'] ?? '').toLowerCase().includes('text/event-stream');
        const armIdle = () => {
          if (!isStream || !(streamIdleTimeoutMs > 0)) return;
          clearIdle();
          idleTimer = setTimeout(() => {
            const wait = streamIdleTimeoutMs >= 1000 ? `${Math.round(streamIdleTimeoutMs / 1000)}s` : `${streamIdleTimeoutMs}ms`;
            const err = new Error(`Stream went silent for ${wait}`);
            err.code = 'STREAM_IDLE_TIMEOUT';
            cleanup();
            destroyStreams(err);
          }, streamIdleTimeoutMs);
          idleTimer.unref?.();
        };

        res.once('end', cleanup);
        res.once('close', cleanup);

        const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304;
        if (noBody) {
          res.resume();
          cleanup();
          settled = true;
          resolve(new Response(null, { status, statusText: res.statusMessage ?? '', headers: resHeaders }));
          return;
        }

        let bodyStream = res;
        if (isStream && streamIdleTimeoutMs > 0) {
          // Reset idle timer on every raw wire byte (including SSE keep-alive comments), only after bytes start arriving.
          const meter = new Transform({
            transform(chunk, _encoding, callback) {
              if (chunk.length > 0) armIdle();
              callback(null, chunk);
            },
          });
          bodyStream = bodyStream.pipe(meter);
          streams.push(meter);
        }

        const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase().trim();
        let decoder = null;
        if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip();
        else if (encoding === 'deflate') decoder = zlib.createInflate();
        else if (encoding === 'br') decoder = zlib.createBrotliDecompress();
        if (decoder) {
          bodyStream = bodyStream.pipe(decoder);
          streams.push(decoder);
          resHeaders.delete('content-encoding');
          resHeaders.delete('content-length');
        }

        for (let i = 0; i < streams.length - 1; i += 1) {
          streams[i].on('error', (err) => {
            cleanup();
            destroyStreams(err);
          });
        }
        bodyStream.once('end', cleanup);
        bodyStream.once('close', () => {
          cleanup();
          if (!res.destroyed && !res.readableEnded) {
            res.destroy();
            req?.destroy();
          }
        });

        const webBody = Readable.toWeb(bodyStream);
        settled = true;
        resolve(new Response(webBody, { status, statusText: res.statusMessage ?? '', headers: resHeaders }));
      };

      const startConnectTimer = () => {
        if (!(connectTimeoutMs > 0)) return;
        connectTimer = setTimeout(() => {
          const err = new Error('Connection timed out');
          err.code = 'UND_ERR_CONNECT_TIMEOUT';
          destroyTransport(err);
          fail(err);
        }, connectTimeoutMs);
        connectTimer.unref?.();
      };

      const trackDirectSocket = (request, secure) => {
        request.on('socket', (socket) => {
          const connected = () => {
            clearConnect();
            socket.setKeepAlive?.(true, 30_000);
          };
          const event = secure ? 'secureConnect' : 'connect';
          if (!socket.connecting && (!secure || socket._secureEstablished !== false)) connected();
          else socket.once(event, connected);
        });
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      startConnectTimer();

      if (proxyUrl && isHttps) {
        const proxyIsHttps = proxyUrl.protocol === 'https:';
        const proxyHost = stripBrackets(proxyUrl.hostname);
        const proxyPort = Number(proxyUrl.port) || (proxyIsHttps ? 443 : 80);
        const proxyAuth = proxyAuthorization(proxyUrl);
        const authority = `${url.hostname}:${url.port || '443'}`;
        // Open the CONNECT tunnel directly over net/tls so authority-form request targets work across all Node and Bun versions.
        const socket = proxyIsHttps
          ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            ...(net.isIP(proxyHost) ? {} : { servername: proxyHost }),
            ...(tlsOptions ?? {}),
          })
          : net.connect({ host: proxyHost, port: proxyPort });
        tunnelSocket = socket;

        let headerBuf = Buffer.alloc(0);
        const onConnectError = (err) => fail(err);
        const onPrematureClose = () => fail(new Error('Proxy closed connection before CONNECT response'));
        const onConnectData = (chunk) => {
          headerBuf = Buffer.concat([headerBuf, chunk]);
          const end = headerBuf.indexOf('\r\n\r\n');
          if (end === -1) {
            if (headerBuf.length > 65536) {
              socket.destroy();
              fail(new Error('Proxy CONNECT response headers too large'));
            }
            return;
          }
          socket.pause();
          socket.off('data', onConnectData);
          socket.off('end', onPrematureClose);
          socket.off('close', onPrematureClose);
          socket.off('error', onConnectError);

          const head = headerBuf.subarray(end + 4);
          const statusLine = headerBuf.subarray(0, end).toString('latin1').split('\r\n', 1)[0];
          const match = /^HTTP\/\d+\.\d+\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
          if (!match) {
            socket.destroy();
            fail(new Error('Malformed proxy CONNECT response'));
            return;
          }
          const code = Number(match[1]);
          if (code !== 200) {
            socket.destroy();
            const reason = match[2]?.trim();
            fail(new Error(`Proxy CONNECT failed: HTTP ${code}${reason ? ` ${reason}` : ''}`));
            return;
          }
          if (settled || signal?.aborted) { socket.destroy(); return; }
          if (head.length) socket.unshift(head);

          const servername = stripBrackets(url.hostname);
          tlsSocket = tls.connect({
            socket,
            ...(net.isIP(servername) ? {} : { servername }),
            ...(tlsOptions ?? {}),
          });
          tlsSocket.on('error', fail);
          tlsSocket.once('secureConnect', () => {
            if (settled || signal?.aborted) { tlsSocket.destroy(); return; }
            clearConnect();
            const agent = new http.Agent({ keepAlive: false });
            agent.createConnection = () => tlsSocket;
            req = http.request({
              hostname: servername,
              port: url.port || 443,
              path: `${url.pathname}${url.search}`,
              method,
              headers: { host: url.host, connection: 'close', ...headers },
              timeout: 0,
              agent,
            }, onResponse);
            req.on('error', fail);
            if (body !== null) req.end(body);
            else req.end();
          });
        };

        socket.on('error', onConnectError);
        socket.on('data', onConnectData);
        socket.once('end', onPrematureClose);
        socket.once('close', onPrematureClose);
        socket.once(proxyIsHttps ? 'secureConnect' : 'connect', () => {
          if (settled || signal?.aborted) { socket.destroy(); return; }
          socket.setKeepAlive?.(true, 30_000);
          const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
          if (proxyAuth) lines.push(`Proxy-Authorization: ${proxyAuth}`);
          socket.write(`${lines.join('\r\n')}\r\n\r\n`);
        });
      } else if (proxyUrl) {
        const proxyIsHttps = proxyUrl.protocol === 'https:';
        const proxyMod = proxyIsHttps ? https : http;
        const proxyAuth = proxyAuthorization(proxyUrl);
        req = proxyMod.request({
          protocol: proxyUrl.protocol,
          hostname: stripBrackets(proxyUrl.hostname),
          port: proxyUrl.port || (proxyIsHttps ? 443 : 80),
          method,
          path: url.href,
          headers: {
            host: url.host,
            ...headers,
            ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
          },
          timeout: 0,
          ...(proxyIsHttps && tlsOptions ? tlsOptions : {}),
        }, onResponse);
        trackDirectSocket(req, proxyIsHttps);
        req.on('error', fail);
        if (body !== null) req.end(body);
        else req.end();
      } else {
        const mod = isHttps ? https : http;
        req = mod.request(url, {
          method,
          headers,
          timeout: 0,
          ...(isHttps && tlsOptions ? tlsOptions : {}),
        }, onResponse);
        trackDirectSocket(req, isHttps);
        req.on('error', fail);
        if (body !== null) req.end(body);
        else req.end();
      }
    });
  };
}

export function createModel(record, config = {}, env = process.env, { fetch: fetchImpl, connectTimeoutMs, streamIdleTimeoutMs } = {}) {
  const route = resolveProviderRoute(record, config, env);
  if (route.requiresApiKey !== false && !route.apiKey) {
    // The env var to export, never a key value; the config key is a discouraged fallback.
    throw new MiniplayerError(`Missing API key for ${route.name}: export ${route.envKey}=... (or set provider.${route.name}.apiKey in the config; discouraged)`);
  }
  const fetch = fetchImpl ?? createFetch({ connectTimeoutMs, streamIdleTimeoutMs, env });

  if (route.kind === 'openai-compatible') {
    const provider = createOpenAICompatible({
      name: route.name,
      baseURL: route.baseURL,
      fetch,
      includeUsage: true,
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

function unwrapStreamError(error) {
  if (error?.cause instanceof Error
    && (error.cause.code === 'STREAM_IDLE_TIMEOUT' || error.message === 'Failed to process successful response')) {
    return error.cause;
  }
  return error;
}

async function collectStream(options, callStreamText = streamText) {
  let streamError;
  const result = callStreamText({
    ...options,
    onError: ({ error }) => { streamError ??= error; },
  });
  try {
    for await (const part of result.fullStream) {
      if (part.type === 'error') streamError ??= part.error;
    }
    if (streamError) throw unwrapStreamError(streamError);
    const [content, text, toolCalls, finishReason, usage, providerMetadata, response] = await Promise.all([
      result.content,
      result.text,
      result.toolCalls,
      result.finishReason,
      result.usage,
      result.providerMetadata,
      result.response,
    ]);
    return { content, text, toolCalls, finishReason, usage, providerMetadata, response };
  } catch (error) {
    throw unwrapStreamError(streamError ?? error);
  }
}

/**
 * One model step. Streams on the wire on every route and returns one complete step result (or a value of the same
 * shape from a mock). `tools` are definitions without a way to run them: the agent loop validates and executes every
 * call itself.
 */
export async function generateStep({
  record, config, env = process.env, prompt, messages, system, tools = [], signal, timeoutMs,
  connectTimeoutMs, streamIdleTimeoutMs, failoverOnRateLimit = false, onRetry, estimatedTokens,
  generateText: callGenerateText, streamText: callStreamText = streamText,
  retryClock = { now: Date.now, wait: sleep },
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
      model: createModel(record, config, env, { connectTimeoutMs, streamIdleTimeoutMs }),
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
    const execute = callGenerateText
      ? () => callGenerateText(options)
      : () => collectStream(options, callStreamText);
    const result = await requestWithBackoff(execute, {
      signal: controller.signal, deadlineSignal, failoverOnRateLimit, retryClock, onRetry, estimatedTokens,
    });
    // Explicit cancellation is never a successful result, even if a backend ignored it.
    signal?.throwIfAborted();
    return result;
  } finally { for (const remove of listeners) remove(); }
}
