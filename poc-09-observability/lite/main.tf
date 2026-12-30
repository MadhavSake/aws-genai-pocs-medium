# POC 09 – Observability, evaluation and cost (lite stack)
#
# The app being watched is the POC 02 RAG app, deployed again here with its own
# prefix so this stack is self-contained:
#
#   ../../poc-02-rag/docs ─► S3 ─► Bedrock Knowledge Base (Titan V2) ─► S3 Vectors
#
#   Browser ─► Lambda function URL (x-poc-key, X-Ray active tracing)
#                ├─ managed: RetrieveAndGenerate ─► system profile (Nova Micro)
#                └─ custom:  Retrieve ─► Converse ─► application inference profile "rag"
#
# What this stack adds on top (observability.tf, eval.tf):
#   - Bedrock model invocation logging ─► CloudWatch Logs (account setting, on only while deployed)
#   - EMF metrics from the Lambdas: tokens, estimated cost, latency, errors, eval scores
#   - metric filters on the invocation log, one dashboard, three alarms
#   - an evaluation Lambda: fixed questions + reference answers, Nova Lite as judge
#   - application inference profiles tagged per feature, for cost allocation
#
# Pay-per-use only. Idle cost: S3 storage for a few KB, CloudWatch dashboard
# (first 3 per account are free) and alarms (first 10 are free).

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region       = data.aws_region.current.region
  account_id   = data.aws_caller_identity.current.account_id
  model_arn    = "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.model_id}"
  judge_arn    = "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.judge_model_id}"
  ask_name     = "${var.name_prefix}-ask"
  eval_name    = "${var.name_prefix}-eval"
  metrics_ns   = "GenAIPOC/POC09"
  build_dir    = "${path.module}/.build"
  departments  = "hr,it,engineering"
  poc_name_tag = "poc-09"
}

module "kb" {
  source = "../../modules/knowledge-base"

  name                     = var.name_prefix
  description              = "POC 09: POC 02 policy documents, watched and evaluated"
  docs_dir                 = "${path.module}/../../poc-02-rag/docs"
  embedding_model_id       = var.embedding_model_id
  embedding_dimensions     = var.embedding_dimensions
  chunk_max_tokens         = var.chunk_max_tokens
  chunk_overlap_percentage = var.chunk_overlap_percentage
}

# ---------------------------------------------------------------------------
# Application inference profiles: one per feature. Each gets its own
# CloudWatch metrics (ModelId = profile ARN) and its tags can be activated as
# cost allocation tags, so Cost Explorer can split Bedrock spend per feature.
# ---------------------------------------------------------------------------
resource "aws_bedrock_inference_profile" "rag" {
  name        = "${var.name_prefix}-rag"
  description = "POC 09 RAG answers custom mode"
  model_source {
    copy_from = local.model_arn
  }
  tags = { Feature = "rag-custom" }
}

resource "aws_bedrock_inference_profile" "judge" {
  name        = "${var.name_prefix}-judge"
  description = "POC 09 evaluation judge"
  model_source {
    copy_from = local.judge_arn
  }
  tags = { Feature = "eval-judge" }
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
  description = "Shared key for the POC 09 RAG UI"
  type        = "SecureString"
  value       = random_password.access_key.result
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

# ---------------------------------------------------------------------------
# Ask API (Lambda + function URL). The workflow builds .build/ask first:
# index.mjs + index.html + node_modules (aws-xray-sdk-core).
# ---------------------------------------------------------------------------
data "archive_file" "ask" {
  type        = "zip"
  source_dir  = "${local.build_dir}/ask"
  output_path = "${local.build_dir}/${local.ask_name}.zip"
}

resource "aws_cloudwatch_log_group" "ask" {
  name              = "/aws/lambda/${local.ask_name}"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "ask" {
  name               = "${local.ask_name}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "ask" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.ask.arn}:*"]
  }

  statement {
    sid       = "XRay"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
    resources = ["*"]
  }

  statement {
    sid       = "KnowledgeBase"
    actions   = ["bedrock:Retrieve", "bedrock:RetrieveAndGenerate"]
    resources = [module.kb.knowledge_base_arn]
  }

  # Managed mode: system profile. Custom mode: application profile, which also
  # needs the foundation model in every Region the profile routes to.
  statement {
    sid     = "GenerationModel"
    actions = ["bedrock:InvokeModel", "bedrock:GetInferenceProfile"]
    resources = [
      local.model_arn,
      aws_bedrock_inference_profile.rag.arn,
      "arn:aws:bedrock:*::foundation-model/${var.foundation_model_id}",
    ]
  }
}

resource "aws_iam_role_policy" "ask" {
  name   = "${local.ask_name}-policy"
  role   = aws_iam_role.ask.id
  policy = data.aws_iam_policy_document.ask.json
}

resource "aws_lambda_function" "ask" {
  function_name    = local.ask_name
  role             = aws_iam_role.ask.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  architectures    = ["arm64"]
  memory_size      = 256
  timeout          = 60
  filename         = data.archive_file.ask.output_path
  source_code_hash = data.archive_file.ask.output_base64sha256

  reserved_concurrent_executions = var.reserved_concurrency

  tracing_config {
    mode = "Active"
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.ask.name
  }

  environment {
    variables = {
      KNOWLEDGE_BASE_ID = module.kb.knowledge_base_id
      # Converse accepts a profile ARN as modelId; RetrieveAndGenerate gets the system profile.
      MODEL_ID          = aws_bedrock_inference_profile.rag.arn
      MODEL_ARN         = local.model_arn
      ACCESS_KEY        = random_password.access_key.result
      NUMBER_OF_RESULTS = tostring(var.number_of_results)
      MAX_TOKENS        = tostring(var.max_tokens)
      DEPARTMENTS       = local.departments
      PRICE_IN_PER_1M   = tostring(var.price_in_per_1m)
      PRICE_OUT_PER_1M  = tostring(var.price_out_per_1m)
      METRICS_NAMESPACE = local.metrics_ns
      SERVICE_NAME      = "rag-ask"
      POC_NAME          = local.poc_name_tag
    }
  }

  depends_on = [aws_iam_role_policy.ask, aws_cloudwatch_log_group.ask]
}

resource "aws_lambda_function_url" "ask" {
  function_name      = aws_lambda_function.ask.function_name
  authorization_type = "NONE"
}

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
