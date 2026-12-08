#!/usr/bin/env bash
# Builds the Lambda layer with DuckDB for linux/arm64 (Graviton) into
# lite/.build/layer/nodejs/node_modules. Terraform zips that folder.
# Runs on any OS/CPU: npm picks the arm64 binary because of the flags.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=lite/.build/layer/nodejs
rm -rf lite/.build/layer
mkdir -p "$OUT"
cp app/package.json "$OUT/"
(cd "$OUT" && npm install --omit=dev --no-audit --no-fund --os=linux --cpu=arm64 --libc=glibc --loglevel=error)
SO="$OUT/node_modules/@duckdb/node-bindings-linux-arm64/libduckdb.so"
test -f "$SO" || { echo "linux-arm64 DuckDB binary missing: $SO" >&2; exit 1; }
du -sh lite/.build/layer
