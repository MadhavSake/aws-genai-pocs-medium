set -euo pipefail
out() { terraform output -raw "$1"; }
python ../tests/check.py --region "$REGION" --pool "$(out user_pool_id)" --client "$(out client_id)" --supervisor "$(out supervisor_arn)" --leave "$(out leave_agent_arn)"
