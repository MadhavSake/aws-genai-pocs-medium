set -euo pipefail
out() { terraform output -raw "$1"; }
case "${CHECK:-bench}" in
  batch-start|batch-status) python ../bench/batch.py "${CHECK#batch-}" --region "$REGION" --bucket "$(out batch_bucket)" --role "$(out batch_role_arn)" --model "$(out small_model_id)" --prefix "$(out prefix)" ;;
  *) python ../bench/run.py --region "$REGION" --prefix "$(out prefix)" ;;
esac
