# Evaluation Lambda: asks the RAG API every question in golden.json (custom and
# managed mode) and lets a judge model score each answer. Not public: the
# workflow invokes it with `aws lambda invoke`.

data "archive_file" "eval" {
  type        = "zip"
  output_path = "${local.build_dir}/${local.eval_name}.zip"

  source {
    content  = file("${path.module}/../app/lambda/eval/index.mjs")
    filename = "index.mjs"
  }
  source {
    content  = file("${path.module}/../app/lambda/eval/golden.json")
    filename = "golden.json"
  }
}

resource "aws_cloudwatch_log_group" "eval" {
  name              = "/aws/lambda/${local.eval_name}"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "eval" {
  name               = "${local.eval_name}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "eval" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.eval.arn}:*"]
  }

  statement {
    sid     = "JudgeModel"
    actions = ["bedrock:InvokeModel", "bedrock:GetInferenceProfile"]
    resources = [
      local.judge_arn,
      aws_bedrock_inference_profile.judge.arn,
      "arn:aws:bedrock:*::foundation-model/${var.judge_foundation_model_id}",
    ]
  }
}

resource "aws_iam_role_policy" "eval" {
  name   = "${local.eval_name}-policy"
  role   = aws_iam_role.eval.id
  policy = data.aws_iam_policy_document.eval.json
}

resource "aws_lambda_function" "eval" {
  function_name    = local.eval_name
  role             = aws_iam_role.eval.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  architectures    = ["arm64"]
  memory_size      = 256
  timeout          = 900
  filename         = data.archive_file.eval.output_path
  source_code_hash = data.archive_file.eval.output_base64sha256

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.eval.name
  }

  environment {
    variables = {
      ASK_URL                = aws_lambda_function_url.ask.function_url
      ACCESS_KEY             = random_password.access_key.result
      JUDGE_MODEL_ID         = aws_bedrock_inference_profile.judge.arn
      JUDGE_PRICE_IN_PER_1M  = tostring(var.judge_price_in_per_1m)
      JUDGE_PRICE_OUT_PER_1M = tostring(var.judge_price_out_per_1m)
      METRICS_NAMESPACE      = local.metrics_ns
      POC_NAME               = local.poc_name_tag
      EVAL_CONCURRENCY       = "3"
      PASS_SCORE             = "4"
    }
  }

  depends_on = [aws_iam_role_policy.eval, aws_cloudwatch_log_group.eval]
}
