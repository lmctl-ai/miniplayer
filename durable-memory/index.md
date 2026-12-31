# Durable Memory Index

This index records durable notes and architectural decisions for miniplayer.

- [2026-09-02-mission-and-design-read.md](./2026-09-02-mission-and-design-read.md): Initial mission, catalog structure, and provider abstraction design.
- [local_ollama_qwen25.md](./local_ollama_qwen25.md): Setup, configuration, and verification for local Ollama + qwen2.5:14b from WSL, including the miniplayer 2.0 check and why qwen2.5 works without tool calling.
- [2026-10-11-harness-v2-design.md](./2026-10-11-harness-v2-design.md): Superseded by v3 where they differ. Harness v2 refactor detailing external tool bridge, prompt builder, compaction, wrap-up, and ACP alignment.
- [2026-10-12-catalog-routes.md](./2026-10-12-catalog-routes.md): Zero-config providers from the lmprice `miniplayer` column: routing and precedence. The fallback table it describes is gone in v3.
- [overview-build-status.md](./overview-build-status.md): Overview, how to build and test, CI layout, current status and next steps.
- [2026-12-30-harness-v3.md](./2026-12-30-harness-v3.md): Harness v3: built-in tools, permissions, pi-format transcripts, one agent loop; decisions and live findings.
- [2026-12-31-llmproxy-defaults.md](./2026-12-31-llmproxy-defaults.md): Automatic `llmproxy/<provider>/<model>` fallback for catalog defaults, key isolation, HTTP 403 failover, and HTTP 402 budget stop.
- [2026-12-31-compaction-and-usage.md](./2026-12-31-compaction-and-usage.md): Default 200k and price-tier compaction thresholds, 429 TPM wait and pre-compaction, and context/cost reporting in `chat` and `acp`.
