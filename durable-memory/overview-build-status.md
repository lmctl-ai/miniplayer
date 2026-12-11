---
title: Overview, build and test, status
summary: What miniplayer is, how to build and test it, CI layout, and current status and next steps.
---

# Overview, build and test, status

Miniplayer is a minimal Node 20+ ESM harness for language models: PROMPT IN, TEXT OUT. See `AGENTS.md` for the architecture rules.

## Build and test

- `npm ci` then `npm test` (Node native runner, hermetic, no network).
- `npm run build:memory-index` regenerates `index.md`; `npm run check:memory` validates notes.
- Standalone binaries come from `scripts/build-bun.mjs` and need Bun.

## CI

- `.github/workflows/ci.yml` calls `node-leg.yml` for ubuntu, arm, macOS and Windows on Node 20 and 22, then a gate job.
- Bun is not installed on CI runners, so the two Bun build tests in `tests/build-bun.test.js` skip with a stated reason unless Bun is present (the binary build test also needs linux-x64).

## Status and next

- Tests pass locally (205 pass, 2 skipped without Bun).
- Next: install Bun in a dedicated CI leg if binary builds should be verified on every push.
