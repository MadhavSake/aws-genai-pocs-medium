# POC 03 – RAG lite stack
#
#   ../docs/**  ──terraform──►  S3 docs bucket
#                                   │  start-ingestion-job (workflow step)
#                                   ▼
#                     Bedrock Knowledge Base ── Titan Text Embeddings V2
#                                   │
#                                   ▼
#                     S3 Vectors bucket + index (cosine, 1024 dims)
#
#   Browser ──► Lambda function URL (public, x-poc-key) ── serves UI and /api/ask
#                 ├─ managed:  RetrieveAndGenerate (KB + Nova Micro profile)
#                 ├─ custom:   Retrieve ─► Converse (own prompt)
#                 └─ retrieve: Retrieve only
#
# Everything is pay-per-use. Idle cost is S3 storage for a few KB of docs and vectors.

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  model_arn  = "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.model_id}"
  fn_name    = "${var.name_prefix}-ask"
}

module "kb" {
  source = "../../modules/knowledge-base"

  name                     = var.name_prefix
  description              = "POC 03: fictional company policies (HR, IT, engineering)"
  docs_dir                 = "${path.module}/../docs"
  embedding_model_id       = var.embedding_model_id
  embedding_dimensions     = var.embedding_dimensions
  chunk_max_tokens         = var.chunk_max_tokens
  chunk_overlap_percentage = var.chunk_overlap_percentage
}

# ---------------------------------------------------------------------------
# Shared key for the UI (not real auth; stops casual scanners spending tokens)
# ---------------------------------------------------------------------------
resource "random_password" "access_key" {
  length  = 24
  special = false
}

resource "aws_ssm_parameter" "access_key" {
  name        = "/${var.name_prefix}/access-key"
  description = "Shared key for the POC 03 RAG UI"
  type        = "SecureString"
  value       = random_password.access_key.result
}

# ---------------------------------------------------------------------------
# Ask API (Lambda + function URL)
# ---------------------------------------------------------------------------
data "archive_file" "code" {
  type        = "zip"
  output_path = "${path.module}/.build/${local.fn_name}.zip"

  source {
    content  = file("${path.module}/../app/lambda/index.mjs")
    filename = "index.mjs"
  }
  source {
    content  = file("${path.module}/../app/web/index.html")
    filename = "index.html"
  }
}

resource "aws_cloudwatch_log_group" "ask" {
  name              = "/aws/lambda/${local.fn_name}"
  retention_in_days = var.log_retention_days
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

resource "aws_iam_role" "ask" {
  name               = "${local.fn_name}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "ask" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.ask.arn}:*"]
  }

  # Retrieve and RetrieveAndGenerate are authorised against the KB ARN.
  statement {
    sid       = "KnowledgeBase"
    actions   = ["bedrock:Retrieve", "bedrock:RetrieveAndGenerate"]
    resources = [module.kb.knowledge_base_arn]
  }

  # RetrieveAndGenerate calls the generation model with the caller's
  # credentials, so the function needs InvokeModel for both modes.
  statement {
    sid     = "GenerationModel"
    actions = ["bedrock:InvokeModel", "bedrock:GetInferenceProfile"]
    resources = [
      local.model_arn,
      "arn:aws:bedrock:*::foundation-model/${var.foundation_model_id}",
    ]
  }
}

resource "aws_iam_role_policy" "ask" {
  name   = "${local.fn_name}-policy"
  role   = aws_iam_role.ask.id
  policy = data.aws_iam_policy_document.ask.json
}

resource "aws_lambda_function" "ask" {
  function_name    = local.fn_name
  role             = aws_iam_role.ask.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  architectures    = ["arm64"]
  memory_size      = 256
  timeout          = 60
  filename         = data.archive_file.code.output_path
  source_code_hash = data.archive_file.code.output_base64sha256

  reserved_concurrent_executions = var.reserved_concurrency

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.ask.name
  }

  environment {
    variables = {
      KNOWLEDGE_BASE_ID = module.kb.knowledge_base_id
      MODEL_ID          = var.model_id
      MODEL_ARN         = local.model_arn
      ACCESS_KEY        = random_password.access_key.result
      NUMBER_OF_RESULTS = tostring(var.number_of_results)
      MAX_TOKENS        = tostring(var.max_tokens)
      DEPARTMENTS       = "hr,it,engineering"
    }
  }

  depends_on = [aws_iam_role_policy.ask, aws_cloudwatch_log_group.ask]
}

resource "aws_lambda_function_url" "ask" {
  function_name      = aws_lambda_function.ask.function_name
  authorization_type = "NONE"
}

# Public URL: both statements are required; the InvokeFunction grant is limited
# to calls that arrive through the function URL.
resource "aws_lambda_permission" "public_url" {
  statement_id           = "PocFunctionUrlPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.ask.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "public_invoke" {
  statement_id             = "PocFunctionUrlInvokeViaUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.ask.function_name
  principal                = "*"
  invoked_via_function_url = true
}
