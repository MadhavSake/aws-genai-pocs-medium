set -euo pipefail
out() { terraform output -raw "$1"; }
python ../tests/check.py --url "$(out gateway_url)" --region "$REGION" --pool "$(out user_pool_id)" --client "$(out client_id)" --mode "$(out enforcement_mode)"
