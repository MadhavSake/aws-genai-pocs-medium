# POC 10 – AgentCore Evaluations + Observability, lite stack
#
#   GitHub Actions: evals/run_eval.py ──InvokeAgentRuntime──► AgentCore Runtime (3 Strands agents)
#        │  ▲ answer + spans                                    ├─ supervisor    own inference profile
#        │                                                      ├─ leave agent   ──► Gateway ──► tools Lambda ──► DynamoDB
#        └──Evaluate (spans + ground truth)──► AgentCore        └─ policy agent  ──► knowledge base (S3 Vectors)
#                                              Evaluations
#
# No public URL, no account-level settings. CloudWatch Transaction Search and Bedrock
# invocation logging stay as they are. Pay-per-use only.

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  name_snake = replace(var.name_prefix, "-", "_") # AgentCore runtime names allow no hyphens
  tools_fn   = "${var.name_prefix}-hr-tools"
  tools_dir  = "${path.module}/../../poc-04-agent/app/lambda" # same HR rules as POC 04
  build_dir  = "${path.module}/.build"
  agent_zip  = "${local.build_dir}/agent.zip"
  agents     = toset(["supervisor", "leave_agent", "policy_agent"])
}

# ---------------------------------------------------------------------------
# One application inference profile per agent: separate CloudWatch metrics
# (ModelId = profile) and cost tags, so model spend can be split per agent.
# ---------------------------------------------------------------------------
resource "aws_bedrock_inference_profile" "agent" {
  for_each = local.agents

  name        = "${var.name_prefix}-${replace(each.key, "_", "-")}"
  description = "POC 10 ${replace(each.key, "_", " ")}"
  model_source {
    copy_from = "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.agent_model_id}"
  }
  tags = { Agent = each.key }
}

# Same fictional company documents as POC 02, in this stack's own knowledge
# base so the POCs can be deployed and destroyed independently.
module "kb" {
  source = "../../modules/knowledge-base"

  name                     = var.name_prefix
  description              = "POC 10: fictional company policies for the policy agent"
  docs_dir                 = "${path.module}/../../poc-02-rag/docs"
  embedding_model_id       = var.embedding_model_id
  embedding_dimensions     = var.embedding_dimensions
  chunk_max_tokens         = var.chunk_max_tokens
  chunk_overlap_percentage = var.chunk_overlap_percentage
}

# ---------------------------------------------------------------------------
# Fictional HR system: one on-demand table
#   EMP#<id>  PROFILE
# ---------------------------------------------------------------------------
resource "aws_dynamodb_table" "hr" {
  name         = "${var.name_prefix}-hr"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }

  attribute {
    name = "sk"
    type = "S"
  }
}

resource "aws_dynamodb_table_item" "employee" {
  for_each = var.demo_employees

  table_name = aws_dynamodb_table.hr.name
  hash_key   = aws_dynamodb_table.hr.hash_key
  range_key  = aws_dynamodb_table.hr.range_key

  item = jsonencode({
    pk             = { S = "EMP#${each.key}" }
    sk             = { S = "PROFILE" }
    name           = { S = each.value.name }
    manager        = { S = each.value.manager }
    annual_balance = { N = tostring(each.value.annual_balance) }
    sick_balance   = { N = tostring(each.value.sick_balance) }
  })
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
# Tools Lambda: the HR tools behind AgentCore Gateway
# ---------------------------------------------------------------------------
data "archive_file" "tools" {
  type        = "zip"
  output_path = "${local.build_dir}/${local.tools_fn}.zip"

  source {
    content  = file("${local.tools_dir}/tools.mjs")
    filename = "tools.mjs"
  }
  source {
    content  = file("${local.tools_dir}/hr.mjs")
    filename = "hr.mjs"
  }
}

resource "aws_cloudwatch_log_group" "tools" {
  name              = "/aws/lambda/${local.tools_fn}"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "tools" {
  name               = "${local.tools_fn}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "tools" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.tools.arn}:*"]
  }

  # Read-only: this POC never books leave.
  statement {
    sid       = "Hr"
    actions   = ["dynamodb:GetItem", "dynamodb:Query"]
    resources = [aws_dynamodb_table.hr.arn]
  }
}

resource "aws_iam_role_policy" "tools" {
  name   = "${local.tools_fn}-policy"
  role   = aws_iam_role.tools.id
  policy = data.aws_iam_policy_document.tools.json
}

resource "aws_lambda_function" "tools" {
  function_name    = local.tools_fn
  role             = aws_iam_role.tools.arn
  runtime          = "nodejs22.x"
  handler          = "tools.handler"
  architectures    = ["arm64"]
  memory_size      = 256
  timeout          = 15
  filename         = data.archive_file.tools.output_path
  source_code_hash = data.archive_file.tools.output_base64sha256

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.tools.name
  }

  environment {
    variables = {
      HR_TABLE = aws_dynamodb_table.hr.name
    }
  }

  depends_on = [aws_iam_role_policy.tools, aws_cloudwatch_log_group.tools]
}
