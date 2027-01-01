# miniplayer

Documentation: [Quick reference](https://www.lmctl.com/tools/miniplayer/) · [LLM skill](https://www.lmctl.com/tools/miniplayer/skill.html) · [Guide](https://www.lmctl.com/tools/miniplayer/guide.html) · [Reference](https://www.lmctl.com/tools/miniplayer/reference.html)

`miniplayer` is a small Node 20+ command line harness for language models. It has two halves:

1. **`run` and `classify`: prompt in, text out.** The model gets exactly the prompt you pass. No tools, no
   context files, no preamble. Made for scripts, and reliable with weak local models such as `ollama/qwen2.5:14b`.
2. **`chat` and `acp`: a coding agent.** The model can read, edit and write files and run commands, under a
   permission level you choose. Every conversation is stored and can be resumed.

Any model of any provider in the catalog is selected by one id, `<provider>/<model>`.

## Upgrading from 2.x

- **`chat` and `acp` can now edit files and run commands by default.** Use `--permissions read-only`, `--permissions workspace`
  or `--no-tools` for less, or set `permissions` in the config.
- Model ids are always `<provider>/<model>`. Bare names fail with suggestions.
- Sessions are stored in a new format. Sessions of 2.x are left where they are and cannot be resumed.
- `durable-memory/index.md` in the prompt, notes at compaction and the wrap-up turn are off unless `"durableMemory": true`.
- Context files are also read from parent directories and the config directory, and `CLAUDE.md` counts.
- `--compact` on `run` and the `source` column of `miniplayer providers` are gone. `--system` no longer turns tools off.

## Install

### With `lmctl`

```sh
lmctl install miniplayer
```

### Standalone Executable (GitHub Releases)

Standalone executables with zero Node or dependency requirements are published on [GitHub Releases](https://github.com/lmctl-ai/miniplayer/releases) for Linux (`x64`, `arm64`), macOS (`arm64`, `x64`), and Windows (`x64`):

```sh
# Download the latest binary and checksums for your platform (a bare Ubuntu needs `apt install curl ca-certificates` first)
curl -LO https://github.com/lmctl-ai/miniplayer/releases/latest/download/miniplayer-linux-x64
curl -LO https://github.com/lmctl-ai/miniplayer/releases/latest/download/SHA256SUMS

# Verify checksum
sha256sum --check --ignore-missing SHA256SUMS

# Put it on your PATH under the name the commands below use
sudo install -m 755 miniplayer-linux-x64 /usr/local/bin/miniplayer
miniplayer --version
```

The standalone program loads no `.env` or `bunfig.toml` from the current folder. An external tool that is a
`.js` file needs `node` on PATH.

### From Source (Node 20+)

```sh
npm install
npm link
miniplayer --help
```

### Version

```sh
miniplayer --version    # also -v or version
```

Prints `miniplayer X.Y.Z` (package version plus git commit and dirty status for dev builds).

## Model catalog

miniplayer selects models from a published catalog: schema-version-1 JSON containing a `records`
array. The dataset is compiled from OpenRouter, LiteLLM, and Moonshot public data and published at:

```
https://lmctl.com/dataset/model_list.json
```

Miniplayer operates **online-first with a local cache**:
* **Cache directory**: `(XDG_CACHE_HOME or ~/.cache)/miniplayer/catalog` containing `model_list.json`
  and `meta.json` (`{ etag, last_checked }`). Created with per-user permissions (`0o700` directory,
  `0o600` files).
* **TTL**: Defaults to 6 hours. Override with `MINIPLAYER_PRICE_TTL` in seconds (`0` forces a refresh).
  Inside the TTL with a valid cache, miniplayer performs **no network calls at all**.
* **ETag revalidation**: Outside the TTL, miniplayer issues a fast `HEAD` request (1,000 ms timeout)
  and compares the `ETag` client-side. If the ETag matches, only `last_checked` in `meta.json` is updated
  without downloading the payload. If the ETag changed, miniplayer downloads the new catalog via `GET`
  (10,000 ms timeout), validates its schema (`schema_version === 1` and `Array.isArray(records)`), and
  promotes it to cache atomically.
* **Offline resilience**: Any network, DNS, timeout, HTTP error, malformed JSON, or failed schema
  validation falls back **silently** to the existing valid cache on disk. A failed download never corrupts
  or replaces a good cache. If no valid cache exists and no network is available, miniplayer exits with
  an error naming the URL, the cache directory, and the `MINIPLAYER_CATALOG` escape hatch.
* **Shared with lmctl**: a fresh copy in lmctl's own cache (`$LMCTL_HOME`, default `~/.lmctl`) is used first, without a
  download. miniplayer never writes there.
* **Pinned local catalog**: Set `MINIPLAYER_CATALOG=/path/to/model_list.json` to pin to a
  specific local file. Pinning disables network checks and cache lookups entirely, ensuring deterministic
  and reproducible behavior in offline and test environments.

## Zero-config providers

No config file is needed. Export the provider's API key and pick a model by its id:

```sh
export ANTHROPIC_API_KEY=...
miniplayer run -m anthropic/claude-opus-5-5 "Summarize this repository"
miniplayer providers            # provider routes and credential status
miniplayer models --routed      # every routed model id, and whether its key is set
miniplayer models --routed --provider xai --json
```

How it works: each catalog record miniplayer can call directly carries a ready-made route in its
`miniplayer` field (`{id, provider, model, sdk, base_url, key_env}`, published by lmprice). `-m` takes
that `id`, always `<provider>/<model>` (`anthropic/claude-opus-5-5`, `openai/gpt-6`,
`together_ai/meta-llama/...`, `openrouter/<gateway id>`). A bare model name fails and suggests full ids.
The route alone decides the SDK (`anthropic`, `openai`, `google` or `openai-compatible`), the base URL and the
key env var, so miniplayer needs no provider table of its own.

Without `-m` or a saved model, miniplayer tries lmprice's marked defaults (`miniplayer.default: true`) in order
of combined input and output price, with unknown prices last. Environment keys and an installed keyless local server
go first (a local server uses its marked default if installed, or its sole listed model if there is exactly one).
Blocked models are skipped, and defaults known not to support tools are only used when no tools are sent.
Config `provider.<name>.apiKey` fallbacks count only when there is neither an environment key nor a local model.
If there is still no direct candidate, and both `llmproxy` settings are present
(`LLMPROXY_URL` and `LLMPROXY_KEY`, or `provider.llmproxy` in the config), miniplayer tries the catalog's supported
defaults through `llmproxy` as `llmproxy/<provider>/<model>` in the same price order.
If the catalog has no default marks or none can be used, specify `-m`; see `miniplayer models --routed`.

Miniplayer prints each automatically attempted model to stderr. Requests stream on the wire on every route over
`node:http`/`node:https` (honoring `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` host/domain/port entries; `ALL_PROXY`
and CIDR ranges are not used, so add `localhost,127.0.0.1` to `NO_PROXY` if using local Ollama alongside `HTTP_PROXY`),
so providers that think silently past 5 minutes are not cut off by runtime HTTP defaults.
Before the first model step succeeds, automatic selection moves to the next candidate, if any, on HTTP 429, HTTP 403
from `llmproxy` (model refused for that key), connection refused, host or network unreachable, DNS failure, or connect
timeout (30s). If `llmproxy` returns HTTP 402
(budget used up), miniplayer stops immediately and shows its message without trying other models.
On the last or only candidate, or after selecting a model, a 429 retries the same model.
Overload responses (HTTP 503 or 529) also retry the same model.
Retries honor `Retry-After` and `"try again in ..."` rate-limit hints (up to 60s per wait) within a bounded retry
window, reporting one line on stderr (or an ACP notice) when waiting; if a single request alone exceeds a
tokens-per-minute limit, `chat` and `acp` compact the session first and retry. When explicitly set, `requestTimeoutMs`
/ `MINIPLAYER_REQUEST_TIMEOUT_MS` still applies to the whole request. Once a stream has begun delivering bytes, 10
minutes of complete wire silence (no data or keep-alives) fails the step cleanly without retrying or failing over so
the session can continue without sending a second paid request. Header, body or total timeouts, connection resets, and
socket hang-ups are not retried: the provider may already have billed the request.

- **Brand-new models**: `<provider>/<any-model>` works for any provider the catalog routes, even if
  that exact model is not listed yet. An unknown provider fails with the list of known providers.
- **Keys**: read from the environment variable the route names (`ANTHROPIC_API_KEY`,
  `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `XAI_API_KEY`, `TOGETHER_API_KEY`, ...).
  miniplayer never stores keys and never prints them; a missing key fails with
  `Missing API key for <provider>: export <KEY_ENV>=...`. A plaintext `provider.<name>.apiKey` in the
  config file still works as a fallback but is discouraged.
- **Overrides**: the config file is only needed to change a base URL
  (`"provider": {"together_ai": {"baseURL": "https://proxy.example/v1"}}`).
- **Ollama** is keyless; `OLLAMA_HOST` (server origin) replaces the default `http://localhost:11434/v1`.
- **llmproxy**: `llmproxy/<provider>/<model>` (for example `llmproxy/anthropic/claude-haiku-5-5`) sends the
  model through an llmproxy server, which holds the provider keys and gives you one app key. Export
  `LLMPROXY_URL` (the server origin) and `LLMPROXY_KEY` (or set `provider.llmproxy.baseURL` and
  `provider.llmproxy.apiKey` in the config). Supported providers: `openai`, `anthropic`,
  `ollama-cloud`, `deepseek`, `openrouter` and `gemini`. A provider's own key is never sent to the proxy,
  and `LLMPROXY_KEY` is never sent to a direct provider.
- **Older catalogs** without routes do not work. miniplayer says so and how to refresh the cache.

## Interaction modes

### 1. Interactive chat (`miniplayer` or `miniplayer chat`)

```sh
miniplayer
miniplayer chat -m deepseek/deepseek-flash
miniplayer chat -m deepseek/deepseek-flash --permissions read-only
miniplayer chat --session <id>                       # continue a stored conversation
miniplayer chat -m ollama/qwen2.5:14b --no-tools --no-context-files
```

- Each tool call prints one line to stderr: `[tool] <name> <command, path or args>`.
- After each turn with token usage, `chat` prints `[context: <used>/<size> tokens, cost: $<amount>]` to stderr (cost is omitted when the model has no catalog pricing).
- `/compact` summarises the conversation so far, `/help` lists the commands, `/exit` leaves.
- `Ctrl-C` cancels a running turn, including its commands; at the prompt it leaves (when stdin is not a terminal, `SIGINT` stops the run like `SIGTERM`).
- On exit (including `SIGTERM` or `SIGINT`), the session id is printed to stderr. When stdin is not a terminal and the last turn failed, `chat` exits non-zero. Every command accepts `--help`. Without `-m`, `--session` keeps the model that answered last.
- `--wrapup` asks the model, on exit, to save what is worth keeping into `durable-memory/` (see "Durable memory").
- Without a command name, piped input is `miniplayer run` (no tools), with `-m` too; only a terminal starts `chat`.

### 2. Pure one-shot prompt (`miniplayer run`)

Execute a single prompt and exit immediately after receiving the response. `run` is **pure**: it never sends tools to the provider, includes no cwd preamble, and reads no context files. The model receives strictly the prompt given:

```sh
miniplayer run -m openai/gpt-5-nano "Summarize this repository in three bullets"
cat prompt.txt | miniplayer run -m ollama/qwen2.5:14b
miniplayer run -m ollama/qwen2.5:14b --file prompt.txt
miniplayer run -m deepseek/deepseek-flash --system "You are an expert editor." "Review this diff"
miniplayer run -m ollama/qwen2.5:14b --system-file sys.txt < input.txt
```

A one-shot run is stored only when you ask for it: `miniplayer run --session new --json "..."` returns a session id
and `miniplayer run --session <id> "..."` continues it (see `examples/example2`).

### 3. Pure response classification (`miniplayer classify`)

Classify a response from stdin or a file without tools or extra system material:

```sh
printf '%s\n' 'The assigned fix is complete; send the next task.' |
  miniplayer classify -m anthropic/claude-haiku-4-5
miniplayer classify -m ollama/qwen2.5:14b --file response.txt
miniplayer classify -m ollama/qwen2.5:14b --system "Custom classification rules" --file response.txt
```

Classification outputs a single compact JSON object:

```json
{"label":"task-done","reason":"The current task is complete but more may remain","confidence":0.96}
```

### 4. Agent Client Protocol (`miniplayer acp`)

Miniplayer speaks JSON-RPC over stdin/stdout implementing the Agent Client Protocol (ACP):

```sh
miniplayer acp -m ollama/qwen2.5:14b
miniplayer acp -m deepseek/deepseek-flash --no-context-files
miniplayer acp -m deepseek/deepseek-flash --system-file agent-prompt.txt
```

Supported: `session/new`, `session/load` (replays the conversation as updates), `session/resume`, `session/prompt`,
`session/cancel`, and `session/update` notifications for text, tool calls, notices, and `usage_update` (`used`, `size`,
and cumulative `cost` in `USD` when priced). `acp` takes the same `--permissions`,
`--no-tools`, `--system` and `--no-context-files` options as `chat`. miniplayer never asks the client for permission:
what the level does not allow is refused. MCP servers and image prompts are not supported.

## Tools

`chat` and `acp` have four built-in tools, close to those of the [pi](https://github.com/earendil-works/pi) agent:

| Tool | Does |
| --- | --- |
| `read` | Reads a text file (up to 2000 lines or 50 KB at a time) or attaches an image |
| `edit` | Replaces exact pieces of text; several edits of one file go in one call |
| `write` | Creates or replaces a file |
| `bash` | Runs a command (no default timeout; optional timeout in seconds); the whole process group is stopped on timeout or cancel, keeping partial output |

`read` recognizes PNG, JPEG, WebP, GIF and BMP by content. Images over 1600 pixels on their longest side
are resized proportionally; smaller images are not enlarged. BMP is converted even when no resizing
is needed. Previews use the smaller of PNG and JPEG for opaque images, and PNG for transparency.
A preview is a still image, not an animation. JPEG previews honor EXIF orientation. The tool always reports
the image's display width and height (and both sizes when resized, so you can crop the original with `bash`
and read the crop for more detail).
If the preview cannot be made or is too large to attach, the original image rules and limits still apply.
JPEG photos of up to 52 megapixels are resized. HEIC and AVIF cannot be attached: the model is told to convert them first.

A failed or refused call is an error result for the model, and the turn goes on. A turn ends after 100 model steps
(`maxSteps`). `--no-tools` turns all tools off. A model whose catalog entry says it cannot call tools runs without
them, with a warning. On Windows, install Git for Windows in a Program Files directory to use the `bash` tool. Chat and ACP can use the other built-in tools without Git Bash.

### Permissions

miniplayer never asks. The level is set before the session starts, by `--permissions <level>` or in the config file:

| Level | `read` | `edit`, `write` | `bash`, external tools |
| --- | --- | --- | --- |
| `read-only` | session directory and `roots` | no | no |
| `workspace` | session directory and `roots` | session directory and `roots` | no |
| `full` (default) | anywhere | anywhere | yes |

```json
{
  "permissions": {
    "level": "workspace",
    "roots": ["~/shared-notes"],
    "tools": { "bash": "allow", "write": "deny" }
  }
}
```

- `tools` changes the answer for one tool. `deny` always holds. With `--permissions`, a configured `allow` cannot go
  beyond the level of the flag.
- Below `full`, the model cannot change miniplayer's own config file or stored sessions.
- Settings are read from your config and flags only, never from the project directory.
- **This is a policy, not a sandbox.** At `full`, the default, the model can do whatever your user account can. Once
  `bash` is allowed, the path limits are only advice. For untrusted input or repositories, use `read-only` or a container.
- Known API keys (the catalog's key variables, `LLMPROXY_KEY`, keys in the config) are replaced by `[redacted]` in tool
  results and errors, when they appear whole. Other secrets, a key that a command splits or encodes, and what the model
  itself writes are not. Commands still inherit your environment.
- Below `full`, a context file or `durable-memory/` that links outside the permitted directories is not used. Hard links
  cannot be told apart from normal files.

### External tools

Your own command line tools can be added in the config, as a command or an object:

```json
{
  "tools": [
    "git",
    { "name": "lmgit", "command": "/usr/local/bin/lmgit", "brief": "Git operations tool" }
  ]
}
```

The model calls them with `args` and optional `stdin`. They run directly, without a shell, in the session directory.
If the tool prints a list of operations for `--list`, the prompt includes it. Standard output is capped at 256 KiB and
standard error at 64 KiB. A name may not be that of a built-in tool.

## What the model is told

- `run`, `classify`: nothing but your prompt, and `--system` if given.
- `chat`, `acp`: a short preamble, the tools and how to use them, your context files, the model and the directory.
- `--system <text>` or `--system-file <path>` replaces all of that, in every command. Tools stay available in `chat`
  and `acp` unless you add `--no-tools`.

Context files are looked for in the config directory, then in every directory from the filesystem root down to the
session directory. In each one the first of `AGENTS.override.md`, `AGENTS.md` and `CLAUDE.md` is used, up to 32 KiB.
They are read again at every turn. Turn them off with `--no-context-files` or `"contextFiles": false`.

## Sessions

```sh
miniplayer sessions             # sessions of this directory: id, time, model, messages, first message
miniplayer sessions --json
```

- Sessions are JSON Lines files in the session format of pi (version 3), one message per line, written as the
  conversation happens: `<home>/sessions/--<directory>--/<time>_<id>.jsonl`, readable only by you. `<home>` is
  `$MINIPLAYER_HOME`, else `$XDG_DATA_HOME/miniplayer`, else `~/.local/share/miniplayer`.
- They hold everything the model saw and did, including file contents and command output.
- A session can only be continued in the directory it was started in, by one process at a time.
- An interrupted turn can be continued: a tool call without a result is reported to the model as such.

### Context compaction

When a conversation nears the compaction threshold, miniplayer asks the model for a summary of the older part and
continues with the summary and the recent messages. The full conversation stays in the session file. By default,
compaction starts at the smaller of 200,000 tokens and the model's window minus 16,384 tokens (or a quarter of a small
window), and stays below any catalog prompt-token tier above which longer prompts cost more; it keeps up to the last
20,000 tokens. `compact.thresholdTokens` and `compact.thresholdRatio` override the default. If compaction fails, the
session continues uncompacted, with a warning. For a model the catalog does not list, set its window:
`"contextWindow": {"ollama/qwen2.5:14b": 32768}`; otherwise 100000 is assumed.

### Durable memory

With `"durableMemory": true`, sessions share notes through the project: `durable-memory/index.md` is part of the
prompt, compaction also writes a `durable-memory/<time>-session-notes.md` and links it in the index, and `chat` ends with
a wrap-up turn. Off by default.

## Configuration file

Configuration lives at `~/.config/miniplayer/config.json`. Set `MINIPLAYER_CONFIG=/path/to/config.json`
to specify an alternative file path.

Example configuration:

```json
{
  "permissions": { "level": "workspace" },
  "tools": ["git"],
  "contextWindow": { "ollama/qwen2.5:14b": 32768 }
}
```

### Config options

Model selection is not a config option. Old `model`, `pool`, `poolOrdered` and `aliases` entries are ignored;
miniplayer reports once that they can be deleted, including the config path.
- `requestTimeoutMs` (or `MINIPLAYER_REQUEST_TIMEOUT_MS`): optional total request timeout in milliseconds for all commands (`run`, `classify`, `chat`, `acp`, compaction and wrap-up). Off by default; requests stream on the wire so thinking silently past 5 minutes is never cut off, while connect failures fail over after 30s and a stream silent for 10 minutes after data begins errors cleanly without retrying.
- `permissions`: see "Permissions".
- `tools`: external tools, see "External tools".
- `maxSteps`: model steps in one turn (default 100).
- `contextFiles`: read context files in `chat` and `acp` (default `true`).
- `contextWindow`: map of model id to context window in tokens.
- `compact`: `thresholdTokens`, or `thresholdRatio` of the window, replaces the point where compaction starts.
- `durableMemory`: see "Durable memory" (default `false`).
- `wrapUp`: run the wrap-up turn when `chat` ends (default: the value of `durableMemory`).
- `provider`: per provider `baseURL`, and `apiKey` (discouraged; use the environment).

### Provider credentials

The route's `key_env` names the environment variable; `miniplayer providers` lists them. The environment wins over
`provider.<name>.apiKey` in the config. Ollama needs no key and defaults to `http://localhost:11434/v1`; `OLLAMA_HOST`
is the server origin, and a configured `provider.ollama.baseURL` wins over it.

## Using ACP in lmctl Teamfiles

Miniplayer integrates directly with `lmctl` as an ACP provider. You can configure miniplayer as a member
inside an `lmctl` Teamfile:

```
_MEMBER_ alias=Worker provider=miniplayer model=anthropic/claude-haiku-5-5 sessiondir=.
```

In `lmctl`, the miniplayer profile runs `miniplayer acp`.

## Commands reference

List chat-capable catalog models and optionally filter them (`id` is the selector to pass to `-m`;
`--json` for machine-readable output):

```sh
miniplayer models
miniplayer models --source openrouter --provider deepseek --max-input-price 1
miniplayer models --routed --provider anthropic     # id, provider, key_set (yes | no | keyless)
```

lmprice's `blocked` records are hidden unless you pass `models --all`. Selecting a blocked ID reports its replacement
and whether it came from `-m` or a saved session, without switching to the replacement. A blocked direct ID fails
locally, while `llmproxy/` warns and lets the proxy decide. Long-running sessions recheck the catalog at its cache TTL.

List providers with their route and whether the key env var is set right now (never its value):

```sh
miniplayer providers
miniplayer providers --json
```

If either `LLMPROXY_URL` or `LLMPROXY_KEY` is nonempty (or `provider.llmproxy.baseURL` or `provider.llmproxy.apiKey`
is set in the config), `providers` also lists `llmproxy`.
Its `url_env` and `key_env` name the variables, and `url_set` and `key_set` report `yes` or `no`
independently. Neither the address nor the key value is ever shown. The proxy has no fixed SDK or base URL;
those fields appear as `-` in text and `null` in JSON. The text table adds `url_env` and `url_set`
columns only when the proxy is listed.

Run one-shot prompt:

```sh
miniplayer run -m deepseek/deepseek-flash "Summarize recent commits"
```

Start interactive chat:

```sh
miniplayer chat -m ollama/qwen2.5:14b
```

Run ACP daemon:

```sh
miniplayer acp -m deepseek/deepseek-flash
```

## Test

Run the hermetic test suite:

```sh
npm test
```

The tests make no network calls. `node scripts/live-check.mjs [member ...]` sends a few small paid prompts to each provider
whose key is set, including a tool session that writes and edits a file, resumes, and has a call refused.

## Manual check with local Ollama

While automated CI and test suites run hermetically without requiring external servers, a manual verification script is provided for developers testing against a real local Ollama instance (such as on WSL2):

```sh
# Defaults to http://localhost:11434 and ollama/qwen2.5:14b
./scripts/manual-ollama-check.sh

# Or with a custom host or model:
OLLAMA_HOST=http://172.18.32.1:11434 ./scripts/manual-ollama-check.sh ollama/qwen2.5:14b
```

The script verifies:
1. `miniplayer run -m <model> "prompt"` (pure prompt execution).
2. `miniplayer classify -m <model> --file <response>` (JSON classification).
3. `miniplayer run -m <model> --system-file <sys> < <input>` (caller-owned system prompt and piped input).

## Platforms

CI runs the hermetic suite on **Node 20 and 22** independently on `ubuntu-latest` (x64), `ubuntu-24.04-arm`, `macos-latest` (arm64), `macos-15-intel` and `windows-latest`. A final gate lists and requires all ten legs; no OS is continue-on-error. Tests are enumerated by a Node launcher rather than shell globs. Each test has a timeout and a suite watchdog catches hangs that block the runner. Use `npm test -- tests/acp-integration.test.js` to run one file. Tool arguments are passed without shell expansion.

POSIX permission bits, catchable SIGTERM, file symlinks that require Windows Developer Mode or elevated privileges, and the Python `pty` fixture have platform-specific checks. CI uses directory junctions for directory-link tests on Windows. Windows file privacy relies on the user profile's ACLs rather than Unix chmod bits. The manual Ollama shell script requires Bash; CI syntax-checks it using Git for Windows Bash on Windows. JavaScript tool files are launched with the active Node runtime, while native executables are launched directly.

## Cutting a release

Releases are triggered on-demand via the dispatch-only GitHub Actions workflow on `main` (publication is refused on other branches, and tags are pinned to the exact commit SHA tested and built):

```sh
# Dispatch next patch release (e.g. v3.0.0 -> v3.0.1)
gh workflow run release.yml -R lmctl-ai/miniplayer

# Or dispatch with an explicit version tag
gh workflow run release.yml -R lmctl-ai/miniplayer -f release_tag=v3.0.0
```

## License

MIT, copyright Lattice Systems LLC; see `LICENSE`. Parts are adapted from pi; see `THIRD_PARTY_NOTICES.md`.
