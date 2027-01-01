#!/usr/bin/env bash
# The compiled program is run in other people's folders: their bunfig.toml and .env must not be loaded.
set -euo pipefail
bin="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
cd "$dir"
printf 'preload = ["./preload.js"]\n' > bunfig.toml
printf 'console.log("LOADED-FROM-FOLDER");\n' > preload.js
# With this loaded, "providers" lists llmproxy.
printf 'LLMPROXY_URL=http://127.0.0.1:1\n' > .env
printf '{"schema_version":1,"records":[]}\n' > catalog.json
unset LLMPROXY_URL LLMPROXY_KEY
out="$(HOME="$dir" MINIPLAYER_CATALOG="$dir/catalog.json" "$bin" providers 2>&1)" || { printf '%s\n' "$out"; echo "FAIL: providers did not run"; exit 1; }
printf '%s\n' "$out"
case "$out" in
  *LOADED-FROM-FOLDER*) echo "FAIL: bunfig.toml of the current folder was loaded"; exit 1 ;;
  *llmproxy*) echo "FAIL: .env of the current folder was loaded"; exit 1 ;;
esac
echo "ok: nothing loaded from the current folder"
