---
title: Overview, build and test, status
summary: What miniplayer is, how to build and test it, CI layout, and current status and next steps.
---

# Overview, build and test, status

Miniplayer is a small Node 20+ ESM harness for language models: pure `run` and `classify`, and a coding agent in `chat` and `acp`. See `AGENTS.md` for the architecture rules.

## Build and test

- `npm ci` then `npm test` (Node native runner, hermetic, no network).
- `index.md` here is edited by hand.
- `node scripts/live-check.mjs` checks real providers (paid, small).
- Standalone binaries come from `scripts/build-bun.mjs` and need Bun.

## CI

- CI is free for public repositories, and that is a main reason why this one is public. Use it on every push and never disable a workflow to save minutes. Limits on CI runs are for private repositories only.
- Test locally before pushing to main, and do not wait for the run.
- `.github/workflows/ci.yml` calls `node-leg.yml` for ubuntu, arm, macOS and Windows on Node 20 and 22, then a gate job.
- Bun is not installed on CI runners, so the two Bun build tests in `tests/build-bun.test.js` skip with a stated reason unless Bun is present (the binary build test also needs linux-x64).

## Status and next

- Version 3.0.0, see `2026-12-30-harness-v3.md`. Published on GitHub Releases as standalone executables and installed directly via `lmctl install miniplayer` (no npm package).
- Next: install Bun in a dedicated CI leg if binary builds should be verified on every push.
