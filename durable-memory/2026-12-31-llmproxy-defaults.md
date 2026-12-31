---
title: Catalog defaults through llmproxy
summary: Automatic selection falls back to llmproxy/<provider>/<model> defaults when no direct default has a key and both proxy settings exist; 403 advances, 402 stops.
---

# Catalog defaults through llmproxy (2026-12-31)

## Decisions

- In `catalogPool` (`src/selection.js`), environment keys and an installed local keyless model come first (`direct`);
  config `provider.<p>.apiKey` fallbacks count only when `direct` is empty, and only when both `direct` and
  `configCandidates` are empty and both proxy settings are configured (`LLMPROXY_URL` or `provider.llmproxy.baseURL`,
  plus `LLMPROXY_KEY` or `provider.llmproxy.apiKey`) are the catalog's marked defaults wrapped via `createProxyRecord`
  as `llmproxy/<provider>/<model>`, keeping their catalog prices and capabilities and skipping providers `llmproxy` does
  not route.
- `miniplayer providers` (`src/cli.js`) also lists `llmproxy` when configured via `provider.llmproxy` in the config file,
  reporting `url_set` and `key_set` as `yes`/`no` without exposing either value.
- Direct routes and `llmproxy` never share keys in either direction (`catalogRoute` also rejects records claiming
  `llmproxy` or `LLMPROXY_KEY`).
- The selected `llmproxy/<provider>/<model>` id is printed to stderr (`model: ...`) and stored in `model_change`
  (`provider: "llmproxy"`, `modelId: "<provider>/<model>"`), so resumed sessions keep it without `-m`.
- In `generateFromPool` (`src/pool.js`), HTTP 403 on an `llmproxy` candidate advances to the next default when one
  remains (a key restricted to a subset of models). HTTP 402 (budget used up) is never retried or failed over;
  `withResponseMessage` (`src/providers.js`) extracts the JSON or text error message when a vendor SDK schema (such as
  `@ai-sdk/google`) would otherwise replace it with generic HTTP status text.
