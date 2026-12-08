# Lambdas, IAM and the UI/API function URL.
#   etl  raw CSV -> quality gate -> curated Parquet (invoked by the deploy workflow after apply)
#   api  UI + Text-to-SQL; its role can only read curated/ and call the model
# Both use the DuckDB layer (built by scripts/build-layer.sh before plan) and
# share one code zip; each has its own role.

locals {
  functions = {
    etl = { handler = "etl.handler", timeout = 300, memory = 1024 }
    api = { handler = "api.handler", timeout = 60, memory = 1024 }
  }

  lambda_files = fileset("${path.module}/../app/lambda", "*.mjs")

  model_arns = [
    "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.model_id}",
    "arn:aws:bedrock:*::foundation-model/${var.foundation_model_id}",
  ]
}

# DuckDB for linux/arm64 (about 26 MB zipped).
data "archive_file" "layer" {
  type        = "zip"
  source_dir  = "${path.module}/.build/layer"
  output_path = "${path.module}/.build/${var.name_prefix}-duckdb-layer.zip"
}

resource "aws_lambda_layer_version" "duckdb" {
  layer_name               = "${var.name_prefix}-duckdb"
  description              = "@duckdb/node-api for linux arm64"
  filename                 = data.archive_file.layer.output_path
  source_code_hash         = data.archive_file.layer.output_base64sha256
  compatible_runtimes      = ["nodejs22.x"]
  compatible_architectures = ["arm64"]
}

data "archive_file" "code" {
  type        = "zip"
  output_path = "${path.module}/.build/${var.name_prefix}.zip"

  dynamic "source" {
    for_each = local.lambda_files
    content {
      content  = file("${path.module}/../app/lambda/${source.value}")
      filename = source.value
    }
  }
  source {
    content  = file("${path.module}/../app/web/index.html")
    filename = "index.html"
  }
}

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "fn" {
  for_each           = local.functions
  name               = "${var.name_prefix}-${each.key}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

# etl: read raw/, replace curated/.
data "aws_iam_policy_document" "etl" {
  statement {
    sid       = "List"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.data.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["raw/*", "curated/*"]
    }
  }
  statement {
    sid       = "ReadRaw"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.data.arn}/raw/*"]
  }
  statement {
    sid       = "WriteCurated"
    actions   = ["s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.data.arn}/curated/*"]
  }
}

# api: read-only on curated/ (no raw data, no writes) + the model.
data "aws_iam_policy_document" "api" {
  statement {
    sid       = "ReadCurated"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.data.arn}/curated/*"]
  }
  statement {
    sid       = "Model"
    actions   = ["bedrock:InvokeModel"]
    resources = local.model_arns
  }
}

locals {
  function_policies = {
    etl = data.aws_iam_policy_document.etl.json
    api = data.aws_iam_policy_document.api.json
  }
}

resource "aws_cloudwatch_log_group" "fn" {
  for_each          = local.functions
  name              = "/aws/lambda/${var.name_prefix}-${each.key}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "logs" {
  for_each                = local.functions
  source_policy_documents = [local.function_policies[each.key]]
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.fn[each.key].arn}:*"]
  }
}

resource "aws_iam_role_policy" "fn" {
  for_each = local.functions
  name     = "${var.name_prefix}-${each.key}-policy"
  role     = aws_iam_role.fn[each.key].id
  policy   = data.aws_iam_policy_document.logs[each.key].json
}

resource "aws_lambda_function" "fn" {
  for_each         = local.functions
  function_name    = "${var.name_prefix}-${each.key}"
  role             = aws_iam_role.fn[each.key].arn
  runtime          = "nodejs22.x"
  handler          = each.value.handler
  architectures    = ["arm64"]
  memory_size      = each.value.memory
  timeout          = each.value.timeout
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256
  layers           = [aws_lambda_layer_version.duckdb.arn]

  ephemeral_storage {
    size = 1024 # MB of /tmp for raw CSV and Parquet copies
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.fn[each.key].name
  }

  environment {
    variables = merge(
      { DATA_BUCKET = aws_s3_bucket.data.bucket },
      each.key == "api" ? { ACCESS_KEY = random_password.access_key.result, MODEL_ID = var.model_id } : {},
    )
  }

  depends_on = [aws_iam_role_policy.fn, aws_cloudwatch_log_group.fn]
}

# ---------------------------------------------------------------------------
# UI / API (public function URL, shared key in the UI)
# ---------------------------------------------------------------------------
resource "aws_lambda_function_url" "api" {
  function_name      = aws_lambda_function.fn["api"].function_name
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "public_url" {
  statement_id           = "PocFunctionUrlPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.fn["api"].function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "public_invoke" {
  statement_id             = "PocFunctionUrlInvokeViaUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.fn["api"].function_name
  principal                = "*"
  invoked_via_function_url = true
}
