#!/usr/bin/env bash
# Lambda source = app/*.py + the policy documents that form the long, cacheable system prompt.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT="$ROOT/lite/.build/src"
rm -rf "$OUT" && mkdir -p "$OUT/docs"
cp "$ROOT"/app/*.py "$OUT/"
find "$ROOT/../poc-02-rag/docs" -name '*.md' -exec cp {} "$OUT/docs/" \;
