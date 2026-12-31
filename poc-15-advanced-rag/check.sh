set -euo pipefail
ARGS=()
if [ "$ACTION" = "apply" ]; then ARGS+=(--ingest); fi
if [ "${CHECK:-all}" = "quick" ]; then ARGS+=(--quick); fi
python ../rag/bench.py --region "$REGION" --kb "$(terraform output -raw knowledge_base_id)" --ds "$(terraform output -raw data_source_id)" "${ARGS[@]}"
