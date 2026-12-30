#!/usr/bin/env bash
# Builds lite/.build/agent.zip (run before plan/apply): linux/arm64 wheels for Python 3.13
# plus the agent code, for AgentCore Runtime direct code deployment.
#
# The zip is built reproducibly (sorted entries, fixed timestamps), so an
# unchanged agent produces the same hash and Terraform does not redeploy it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/lite/.build"
PY_VERSION="${PY_VERSION:-3.13}"
rm -rf "$OUT/agent-pkg" "$OUT/agent.zip"
mkdir -p "$OUT/agent-pkg"

echo "== agent: installing linux/arm64 wheels for Python $PY_VERSION"
python3 -m pip install --quiet --disable-pip-version-check --no-compile \
  --platform manylinux2014_aarch64 --implementation cp --python-version "$PY_VERSION" \
  --only-binary=:all: --target "$OUT/agent-pkg" -r "$ROOT/agent/requirements.txt"
cp "$ROOT/agent/main.py" "$ROOT/agent/team.py" "$ROOT/agent/telemetry.py" "$OUT/agent-pkg/"

python3 - "$OUT/agent-pkg" "$OUT/agent.zip" <<'PY'
import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
entries = []
for root, dirs, files in os.walk(src):
    dirs[:] = sorted(d for d in dirs if d != "__pycache__")
    for f in sorted(files):
        if not f.endswith(".pyc"):
            entries.append(os.path.join(root, f))
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for path in entries:
        info = zipfile.ZipInfo(os.path.relpath(path, src), date_time=(2020, 1, 1, 0, 0, 0))
        info.external_attr = 0o100644 << 16  # rw-r--r--, what AgentCore Runtime expects for files
        info.compress_type = zipfile.ZIP_DEFLATED
        with open(path, "rb") as fh:
            z.writestr(info, fh.read())
print(f"{dst}: {len(entries)} files, {os.path.getsize(dst) / 1e6:.1f} MB")
PY
rm -rf "$OUT/agent-pkg"
