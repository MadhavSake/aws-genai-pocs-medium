# POC 04 – HR assistant on Amazon Bedrock AgentCore, lite stack (AgentCore resources: agentcore.tf)
#
#   Browser ──► chat Lambda (function URL, x-poc-key) ──InvokeAgentRuntime──► AgentCore Runtime
#                  │  binds session ↔ employee                                 Strands agent (Python)
#                  ▼                                                            │  Nova Lite
#               DynamoDB ◄── tools Lambda ◄── AgentCore Gateway (MCP, IAM) ◄───┤  hooks: identity, check-before-apply,
#               (profiles,   hr.mjs rules                                       │         confirmation interrupt
#                requests,                                                      ├─► knowledge base (S3 Vectors)
#                sessions)                                                      └─► AgentCore Memory (history)
#
# Pay-per-use only. Idle cost is S3 storage for the docs, vectors and the agent zip.

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  name_snake = replace(var.name_prefix, "-", "_") # AgentCore runtime and memory names allow no hyphens
  chat_fn    = "${var.name_prefix}-chat"
  tools_fn   = "${var.name_prefix}-hr-tools"
  app_dir    = "${path.module}/../app"
  build_dir  = "${path.module}/.build"
  agent_zip  = "${local.build_dir}/agent.zip"
}

# Same fictional company documents as POC 02, in this stack's own knowledge
# base so the two POCs can be deployed and destroyed independently.
module "kb" {
  source = "../../modules/knowledge-base"

  name                     = var.name_prefix
  description              = "POC 04: fictional company policies for the HR agent"
  docs_dir                 = "${path.module}/../../poc-02-rag/docs"
  embedding_model_id       = var.embedding_model_id
  embedding_dimensions     = var.embedding_dimensions
  chunk_max_tokens         = var.chunk_max_tokens
  chunk_overlap_percentage = var.chunk_overlap_percentage
}

# ---------------------------------------------------------------------------
# Fictional HR system: one on-demand table
#   EMP#<id>     PROFILE | REQ#<start>#<request id>
#   SESSION#<id> OWNER   (TTL)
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

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }
}

# Terraform owns the profiles, so every apply resets balances to the seed
# values. Leave requests created by the agent are not managed here.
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

# ---------------------------------------------------------------------------
# Shared key for the UI (not real auth; stops casual scanners spending tokens)
# ---------------------------------------------------------------------------
resource "random_password" "access_key" {
  length  = 24
  special = false
}

resource "aws_ssm_parameter" "access_key" {
  name        = "/${var.name_prefix}/access-key"
  description = "Shared key for the POC 04 HR agent UI"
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
# Tools Lambda: the HR tools behind AgentCore Gateway
# ---------------------------------------------------------------------------
data "archive_file" "tools" {
  type        = "zip"
  output_path = "${local.build_dir}/${local.tools_fn}.zip"

  source {
    content  = file("${local.app_dir}/lambda/tools.mjs")
    filename = "tools.mjs"
  }
  source {
    content  = file("${local.app_dir}/lambda/hr.mjs")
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

  # apply_leave: balance update + request insert in one transaction
  # (TransactWriteItems is authorised per item action).
  statement {
    sid       = "Hr"
    actions   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:PutItem", "dynamodb:ConditionCheckItem"]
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

# ---------------------------------------------------------------------------
# Chat Lambda: UI + API, invokes the agent runtime (package from scripts/build.sh)
# ---------------------------------------------------------------------------
data "archive_file" "chat" {
  type        = "zip"
  source_dir  = "${local.build_dir}/chat"
  output_path = "${local.build_dir}/${local.chat_fn}.zip"
}

resource "aws_cloudwatch_log_group" "chat" {
  name              = "/aws/lambda/${local.chat_fn}"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "chat" {
  name               = "${local.chat_fn}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "chat" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.chat.arn}:*"]
  }

  statement {
    sid     = "InvokeAgent"
    actions = ["bedrock-agentcore:InvokeAgentRuntime"]
    resources = [
      aws_bedrockagentcore_agent_runtime.hr.agent_runtime_arn,
      "${aws_bedrockagentcore_agent_runtime.hr.agent_runtime_arn}/runtime-endpoint/*",
    ]
  }

  # Session ownership and the employee picker only; the chat API never writes leave data.
  statement {
    sid       = "Sessions"
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem"]
    resources = [aws_dynamodb_table.hr.arn]
  }
}

resource "aws_iam_role_policy" "chat" {
  name   = "${local.chat_fn}-policy"
  role   = aws_iam_role.chat.id
  policy = data.aws_iam_policy_document.chat.json
}

resource "aws_lambda_function" "chat" {
  function_name    = local.chat_fn
  role             = aws_iam_role.chat.arn
  runtime          = "nodejs22.x"
  handler          = "chat.handler"
  architectures    = ["arm64"]
  memory_size      = 256
  timeout          = 120
  filename         = data.archive_file.chat.output_path
  source_code_hash = data.archive_file.chat.output_base64sha256

  reserved_concurrent_executions = var.reserved_concurrency

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.chat.name
  }

  environment {
    variables = {
      HR_TABLE            = aws_dynamodb_table.hr.name
      AGENT_RUNTIME_ARN   = aws_bedrockagentcore_agent_runtime.hr.agent_runtime_arn
      ACCESS_KEY          = random_password.access_key.result
      DEMO_EMPLOYEES      = join(",", sort(keys(var.demo_employees)))
      SESSION_TTL_SECONDS = "3600"
    }
  }

  depends_on = [aws_iam_role_policy.chat, aws_cloudwatch_log_group.chat]
}

resource "aws_lambda_function_url" "chat" {
  function_name      = aws_lambda_function.chat.function_name
  authorization_type = "NONE"
}

# Public URL: both statements are required; the InvokeFunction grant is limited
# to calls that arrive through the function URL.
resource "aws_lambda_permission" "public_url" {
  statement_id           = "PocFunctionUrlPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.chat.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "public_invoke" {
  statement_id             = "PocFunctionUrlInvokeViaUrl"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.chat.function_name
  principal                = "*"
  invoked_via_function_url = true
}
