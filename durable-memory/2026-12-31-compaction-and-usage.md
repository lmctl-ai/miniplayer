---
title: Compaction threshold, TPM recovery, and usage reporting
summary: Cap default auto-compaction at 200k and below higher-priced prompt tiers, wait or compact on 429 TPM errors, and report context size and session cost in chat and ACP.
---

# Compaction threshold, TPM recovery, and usage reporting (2026-12-31)

## How other harnesses set compaction thresholds

- pi: compacts at `contextWindow - reserveTokens` (`reserveTokens = 16384`, `keepRecentTokens = 20000`) with no cap on 1M-token windows.
- Claude Code: auto-compacts around 367k-400k tokens by default on 1M-window models to curb cache/input cost and context degradation (`CLAUDE_CODE_AUTO_COMPACT_WINDOW` overrides).
- Codex: auto-compacts at 90% of the model's context window by default (`model_auto_compact_token_limit` in `config.toml` overrides).

## Decisions

- Default compaction threshold (`src/compaction.js`): `Math.min(200_000, cap - Math.min(16_384, Math.floor(cap / 4)))`, where `cap` is `Math.min(window, tier)` when `priceTierTokens(record)` detects a higher-cost prompt tier in `record.pricing_tiers` / `api_price_tiers` or `record.pricing.source_cost_fields` (`above_<N>k_tokens`). Explicit `config.compact.thresholdTokens` and `config.compact.thresholdRatio` still take precedence over the default and tier cap.
- Rate-limit recovery (`src/providers.js`, `src/agent-loop.js`): `tryAgainMs` parses `"try again in ..."` / `"retry in ..."` durations (ms, s, m, h, `"a minute"`), waiting up to 60s per hint inside a 120s window (refusing hints over 60s immediately, and falling back to at least exponential backoff after 3 short hints) and emitting one line on stderr and via `onModelNotice` (`agent_thought_chunk` in ACP). When `parseRateLimitError` detects a 429 tokens-per-minute error where a single request exceeds the limit (`Requested > Limit`, or estimated context tokens > `Limit`), `requestWithBackoff` throws immediately without sleeping and `Agent.compactForRateLimit` compacts below `Limit` first (skipping compaction if the kept tail alone already exceeds `Limit`), remembers `Limit` for later steps, emits one summary line, and retries the step.
- Context size and session cost (`src/agent-loop.js`, `src/cli.js`, `src/acp.js`): `Agent.usageSummary` sums `usage.cost.total` across all entries in `activePath()` (including `compaction` entries and compacted turns) and pairs it with current `used` and `size` tokens once real token usage is recorded (`totalTokens > 0`). `chat` writes `[context: <used>/<size> tokens, cost: $<amount>]` to stderr at the end of each turn (omitting `cost` when unpriced); `acp` emits the standard `sessionUpdate: "usage_update"` notification (`{ used, size, cost: { amount, currency: "USD" } }`) after `session/prompt` and `session/load`.
