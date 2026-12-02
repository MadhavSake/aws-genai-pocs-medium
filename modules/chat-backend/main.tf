terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
}

# index.mjs, plus the web UI when the function serves it itself (no CloudFront).
data "archive_file" "code" {
  type        = "zip"
  output_path = "${path.root}/.build/${var.name}.zip"

  source {
    content  = file("${var.source_dir}/index.mjs")
    filename = "index.mjs"
  }

  dynamic "source" {
    for_each = var.web_index_file == null ? [] : [var.web_index_file]
    content {
      content  = file(source.value)
      filename = "index.html"
    }
  }
}

resource "aws_cloudwatch_log_group" "this" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = var.log_retention_days
  kms_key_id        = var.kms_key_arn
}

# ---------------------------------------------------------------------------
# IAM: least privilege
# ---------------------------------------------------------------------------
data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "this" {
  name               = "${var.name}-role"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "permissions" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this.arn}:*"]
  }

  # Cross-Region inference: allow the profile in this Region and the
  # foundation model in whichever destination Region the profile routes to.
  statement {
    sid     = "BedrockInvoke"
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = [
      "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.model_id}",
      "arn:aws:bedrock:*::foundation-model/${var.foundation_model_id}",
    ]
  }

  statement {
    sid       = "SessionHistory"
    actions   = ["dynamodb:Query", "dynamodb:PutItem", "dynamodb:BatchWriteItem"]
    resources = [var.table_arn]
  }

  dynamic "statement" {
    for_each = var.tracing_mode == "Active" ? [1] : []
    content {
      sid       = "XRay"
      actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
      resources = ["*"]
    }
  }
}

# Stack-specific permissions (quota table, guardrail, KMS, ...).
data "aws_iam_policy_document" "combined" {
  source_policy_documents = compact([
    data.aws_iam_policy_document.permissions.json,
    var.extra_policy_json,
  ])
}

resource "aws_iam_role_policy" "this" {
  name   = "${var.name}-policy"
  role   = aws_iam_role.this.id
  policy = data.aws_iam_policy_document.combined.json
}

# ---------------------------------------------------------------------------
# Function + streaming function URL
#   AWS_IAM: only a CloudFront distribution with OAC can call it
#   NONE:    public URL; the handler still requires the x-poc-key header
# ---------------------------------------------------------------------------
resource "aws_lambda_function" "this" {
  function_name    = var.name
  role             = aws_iam_role.this.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  architectures    = ["arm64"]
  memory_size      = var.memory_mb
  timeout          = var.timeout_seconds
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256

  reserved_concurrent_executions = var.reserved_concurrency

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.this.name
  }

  tracing_config {
    mode = var.tracing_mode
  }

  environment {
    variables = merge({
      MODEL_ID         = var.model_id
      TABLE_NAME       = var.table_name
      ACCESS_KEY       = var.access_key
      SYSTEM_PROMPT    = var.system_prompt
      MAX_TOKENS       = tostring(var.max_tokens)
      MAX_TURNS        = tostring(var.max_turns)
      MAX_INPUT_CHARS  = tostring(var.max_input_chars)
      HISTORY_TTL_DAYS = tostring(var.history_ttl_days)
    }, var.extra_environment)
  }

  depends_on = [aws_iam_role_policy.this, aws_cloudwatch_log_group.this]
}

resource "aws_lambda_function_url" "this" {
  count              = var.create_function_url ? 1 : 0
  function_name      = aws_lambda_function.this.function_name
  authorization_type = var.url_auth_type
  invoke_mode        = "RESPONSE_STREAM"
}

# Public URL: both statements are required; the InvokeFunction grant is limited
# to calls that arrive through the function URL.
resource "aws_lambda_permission" "public_url" {
  count                  = var.create_function_url && var.url_auth_type == "NONE" ? 1 : 0
  statement_id           = "PocFunctionUrlPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.this.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "public_invoke" {
  count                    = var.create_function_url && var.url_auth_type == "NONE" ? 1 : 0
  statement_id             = "PocFunctionUrlInvokeViaUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.this.function_name
  principal                = "*"
  invoked_via_function_url = true
}
