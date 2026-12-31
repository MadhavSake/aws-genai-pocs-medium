set -euo pipefail
out() { terraform output -raw "$1"; }
rm -f result.md
CODE=0
CHECK="${CHECK:-all}"
if [ "$CHECK" != "redteam" ]; then
  python ../baseline/check.py --region "$REGION" --prefix "$(out prefix)" --guardrail "$(out guardrail_id)" --version "$(out guardrail_version)" || CODE=1
fi
if [ "$CHECK" != "baseline" ]; then
  python ../redteam/run.py --region "$REGION" --prefix "$(out prefix)" || CODE=1
fi
exit "$CODE"
