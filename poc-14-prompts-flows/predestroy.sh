set -euo pipefail
FLOW=$(terraform output -raw flow_id 2>/dev/null || true)
if [[ "$FLOW" =~ ^[A-Z0-9]{10}$ ]]; then python ../ops/flow_ops.py cleanup --region "$REGION" --flow "$FLOW"; fi
