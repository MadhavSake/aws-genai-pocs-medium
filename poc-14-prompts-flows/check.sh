set -euo pipefail
rm -f result.md
python ../ops/flow_ops.py "${CHECK:-test}" --region "$REGION" --flow "$(terraform output -raw flow_id)"
