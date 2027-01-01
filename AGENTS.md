# AGENTS.md — Contributor & Agent Guide for Miniplayer (Harness v3)

Welcome to `miniplayer`, a small Node 20+ ESM harness for language models. `run` and `classify` follow **PROMPT IN,
TEXT OUT**: no tools, no context files, so they work with weak local models and in scripts that decide everything
themselves. `chat` and `acp` are a coding agent with four built-in tools, stored sessions and a permission policy.

## Relationships

```repo-map
repo: lmctl-ai/miniplayer
depends_on: lmctlhq/lmprice
publishes_to: url:https://github.com/lmctl-ai/miniplayer/releases
dependents: lmctl-ai/lminstall
```


## Durable memory

Project knowledge lives in `durable-memory/`. Start at `durable-memory/index.md`, then open only the relevant chapters (`overview-build-status.md` covers build, test, CI and status). Markdown only, one h1 per note, no emoji, no secrets.

## Core Architecture & Design Principles

1. **`run` and `classify` are pure**: the model receives the prompt and an optional `--system`, nothing else. Tools are
   never sent. Nothing is stored except for `run --session`. Wrap-up only with `--wrapup`.
2. **Context files** (`src/context.js`): `chat` and `acp` read `AGENTS.override.md`, `AGENTS.md` or `CLAUDE.md` (first match per
   directory) from the config directory and from the filesystem root down to the session directory. Never in `run` or
   `classify`. Off with `--no-context-files` or `"contextFiles": false`. Missing files are fine; unreadable ones are a warning.
   `durable-memory/index.md` is read only with `"durableMemory": true`.
3. **The caller owns the system prompt**: `--system` / `--system-file` replaces every section in every mode. Tools stay
   declared in `chat` and `acp` unless `--no-tools`.
4. **One loop** (`src/agent-loop.js`): `Agent.turn()` serves all commands. One `streamText` call collected into a single
   step is one step (streaming on the wire on every route). The loop, not the AI SDK, validates and runs tool calls. A
   message is appended to the transcript before anything acts on it. Pool failover happens only before the first step of
   a turn has succeeded.
5. **Tools** (`src/tools/`, `src/external-tools.js`): `read`, `bash`, `edit`, `write`, plus configured external commands. A tool is
   `{name, description, parameters, snippet, guidelines, prepare?, execute}` and knows nothing about permissions. Errors are
   results for the model. A model with `supports_function_calling === false` runs tool-free with a warning.
   `read` previews images at up to 1600 pixels on the longest side, noting both display sizes and honoring JPEG EXIF orientation.
   It never upscales, converts BMP, and uses the smaller of PNG or JPEG for opaque previews and PNG for transparency.
   If a preview cannot be made, the original attachment rules still apply.
   HEIC and AVIF are recognized and refused with a note on converting them, never shown as text.
6. **Permissions** (`src/permissions.js`): decided from the user's config and flags, never by asking, never from the project
   directory. Default `full`. The path that was checked is the path the tool opens. It is a policy, not a sandbox.
7. **Transcript** (`src/transcript.js`, `src/messages.js`): pi's session format, version 3, append-only JSONL. Files must stay
   loadable by pi's `SessionManager`. What the model sees is derived from the file on every request; repairs (unanswered calls,
   failed replies) are made in memory only. Do not add entry types or change field meanings. One writer per session.
8. **Compaction** (`src/compaction.js`): a summary entry; nothing is removed from the file. Never cut between a tool call and its
   result. Default threshold is the smaller of 200,000 tokens and `window - min(16384, floor(window / 4))`, staying below any
   catalog prompt-token tier where longer prompts cost more (`compact.thresholdTokens` / `thresholdRatio` override first).
   On HTTP 429 tokens-per-minute limits, wait for `"try again in N s"` (bounded) with a one-line stderr / ACP notice, or
   compact first when a single request exceeds the limit. `chat` logs `[context: <used>/<size> tokens, cost: $<amount>]` on
   stderr and `acp` emits `usage_update`. A failed compaction is a warning, and is not tried again in the same turn.
9. **Secrets**: known key values are redacted (`src/redact.js`) from tool results and errors before they are stored, sent or
   printed. Never print a key value; name its variable.
10. **No default work timeouts; streaming on the wire**: `bash`, external tools, `run`, `classify`, `chat`, `acp`,
    compaction and wrap-up have no default total timeout (`bash` still takes an optional `timeout` in seconds;
    `requestTimeoutMs` / `MINIPLAYER_REQUEST_TIMEOUT_MS` apply when explicitly set). Every route streams on the wire over
    `node:http`/`node:https` (`createFetch`), honoring `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` while bypassing
    undici/Bun fixed 300s/360s limits so providers that send nothing while thinking are never cut off. Pool failover happens only on pre-connect failures (`CONNECT_TIMEOUT_MS`, 30s),
    HTTP 429, or llmproxy HTTP 403—never once the model has begun answering. Once an SSE stream starts delivering bytes,
    prolonged wire silence (`STREAM_IDLE_TIMEOUT_MS`, 10 min, reset on every raw byte including keep-alives) errors
    cleanly without retrying so the session goes on. Short discovery probes (version 2s, catalog 1s/10s, local Ollama
    1.5s, external tool `--list` 3s) stay bounded. Cancelling kills tool process groups and keeps partial output in the
    transcript so a broken turn never loses prior work and the session goes on.

## Provider routing (catalog routes)

- The catalog's `miniplayer: {id, provider, model, sdk, base_url, key_env}` column is the only source of routing
  (`src/providers.js`): sdk -> AI SDK factory, baseURL = config `provider.<p>.baseURL` > `OLLAMA_HOST`+/v1 (ollama) >
  record `base_url` > SDK default, apiKey = `env[key_env]` > config `provider.<p>.apiKey` (discouraged), `key_env: null` =
  keyless. Do not add provider knowledge.
- Model ids are always `<provider>/<model>` (`src/selector.js`). A listed `miniplayer.id` matches; an unlisted model of a routed
  provider passes through, except when lmprice supplies a blocked record. The catalog supplies both blocks and the default
  pool via `miniplayer.default` (`src/selection.js`); never hard-code a real model ID. Without `-m`, a saved session keeps its model rather than
  entering the default pool. Config `model`, `pool`, `poolOrdered` and `aliases` are ignored with a notice.
- `llmproxy/<provider>/<model>` is handled before the catalog (`createProxyRecord`, `proxyRoute`): supported upstreams
  are `openai`, `anthropic`, `ollama-cloud`, `deepseek`, `openrouter` and `gemini` (`/gemini/v1beta`, `google` SDK).
  Address from `LLMPROXY_URL`, key from `LLMPROXY_KEY`, with fallbacks to `provider.llmproxy.baseURL` and
  `provider.llmproxy.apiKey`.
  Never fall back to an upstream provider's own key, or use `LLMPROXY_KEY` for a direct provider. Environment keys and
  an installed local keyless model come first; config `apiKey` fallbacks count only when neither is present, and if there
  is still no direct candidate and both proxy settings are present, `catalogPool` routes the catalog's supported defaults
  through `llmproxy` as `llmproxy/<provider>/<model>` in the same price order.
  In automatic `llmproxy` selection, HTTP 403 advances to the next default while HTTP 402 stops immediately and shows
  its message. llmproxy refuses request fields it does not know, so run the live check through it after adding one.
- OpenAI is called with `store: false`; reasoning is replayed to the model that wrote it, on every route.
- `miniplayer providers` / `models --routed` report `key_set` as yes/no/keyless, never the key value.
  `providers` also lists llmproxy if either proxy setting is nonempty in the environment or `provider.llmproxy` config,
  reporting `url_set` and `key_set` without any address or key value.

## Running Tests

All tests are hermetic and run via Node's native test runner without network or external tool dependencies:

```bash
npm test
```

`tests/helpers.js` has the shared fakes: catalog records, an OpenAI-compatible server, an ACP client. `mock/Tools` is a model
that calls the tools given in the prompt as JSON (`[{"name": "read", "input": {"path": "x"}}]`). Every test file imports
`tests/isolate.js` first (a test checks this), so running one file directly uses a temporary home, session store and
config, never yours.

## Adding a Tool to Configuration

Add an entry to `~/.config/miniplayer/config.json`:

```json
{
  "tools": [
    "git",
    {
      "name": "lmgit",
      "command": "lmgit",
      "brief": "Git operations tool"
    }
  ]
}
```

Tool names are sanitized to `[a-zA-Z0-9_-]` and may not be those of built-in tools. The command must be an executable binary in `$PATH` or an absolute path.

## Live check

`node scripts/live-check.mjs [member ...]` runs a few tiny paid prompts per provider whose key is set (`--list` shows the
members). It uses an empty config and its own session store. Run it after a change to routing, sessions,
tools or requests. `--keep` leaves the session files for inspection.

## Manual Ollama Verification

To verify real behavior on WSL2 or local setups with Ollama:

```bash
./scripts/manual-ollama-check.sh
```

Tests `run`, `classify`, and `run --system-file` against `OLLAMA_HOST` (default `http://localhost:11434`) using `ollama/qwen2.5:14b`.

## Testing via ACP

Miniplayer implements ACP JSON-RPC over stdin/stdout:

```bash
miniplayer acp -m ollama/qwen2.5:14b
```

Send JSON-RPC requests (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`). To test offline without API keys or models, use synthetic mock selectors such as `-m mock/Echo` or `-m mock/Adder`.
