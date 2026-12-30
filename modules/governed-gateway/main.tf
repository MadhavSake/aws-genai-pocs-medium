# User JWT (Cognito) ──► AgentCore Gateway ──► Cedar policy engine: allow or deny ──► tools Lambda
#
# No fixed cost: Cognito Lite tier, Gateway, Policy and Lambda are all pay-per-use.

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  snake      = replace(var.name, "-", "_")
  tools_fn   = "${var.name}-tools"

  employee_id = { name = "employee_id", type = "string", description = "Employee ID, for example E1001" }
  amount      = { name = "amount", type = "integer", description = "Amount in rupees, whole number" }
  tools = {
    get_leave_balance = { description = "Returns the annual leave balance of one employee.", args = [local.employee_id] }
    submit_expense    = { description = "Submits an expense claim for one employee.", args = [local.employee_id, local.amount] }
    approve_expense = {
      description = "Approves an expense claim."
      args        = [{ name = "expense_id", type = "string", description = "Expense ID, for example X-501" }, local.amount]
    }
    delete_employee = { description = "Deletes an employee record permanently.", args = [local.employee_id] }
  }
}

# ---------------------------------------------------------------------------
# Users
# ---------------------------------------------------------------------------
resource "aws_cognito_user_pool" "this" {
  name                = "${var.name}-users"
  user_pool_tier      = "LITE"
  deletion_protection = "INACTIVE"

  # Cedar compares username with employee_id: keep "E1001" as typed.
  username_configuration {
    case_sensitive = true
  }
  admin_create_user_config {
    allow_admin_create_user_only = true
  }
}

resource "aws_cognito_user_pool_client" "this" {
  name                          = "${var.name}-client"
  user_pool_id                  = aws_cognito_user_pool.this.id
  explicit_auth_flows           = ["ALLOW_ADMIN_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]
  prevent_user_existence_errors = "ENABLED"
  access_token_validity         = 60
  token_validity_units {
    access_token = "minutes"
  }
}

resource "aws_cognito_user_group" "this" {
  for_each     = toset(values(var.users))
  name         = each.key
  user_pool_id = aws_cognito_user_pool.this.id
}

resource "aws_cognito_user" "this" {
  for_each       = var.users
  user_pool_id   = aws_cognito_user_pool.this.id
  username       = each.key
  message_action = "SUPPRESS"
}

resource "aws_cognito_user_in_group" "this" {
  for_each     = var.users
  user_pool_id = aws_cognito_user_pool.this.id
  username     = aws_cognito_user.this[each.key].username
  group_name   = aws_cognito_user_group.this[each.value].name
}

# ---------------------------------------------------------------------------
# Tools Lambda
# ---------------------------------------------------------------------------
data "archive_file" "tools" {
  type        = "zip"
  source_file = "${path.module}/tools/index.py"
  output_path = "${path.root}/.build/${local.tools_fn}.zip"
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

resource "aws_cloudwatch_log_group" "tools" {
  name              = "/aws/lambda/${local.tools_fn}"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "tools" {
  name               = "${local.tools_fn}-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

resource "aws_iam_role_policy" "tools" {
  name = "logs"
  role = aws_iam_role.tools.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.tools.arn}:*"
    }]
  })
}

resource "aws_lambda_function" "tools" {
  function_name                  = local.tools_fn
  role                           = aws_iam_role.tools.arn
  runtime                        = "python3.13"
  handler                        = var.tools_handler
  architectures                  = ["arm64"]
  memory_size                    = 128
  timeout                        = 10
  reserved_concurrent_executions = var.tools_reserved_concurrency
  filename                       = data.archive_file.tools.output_path
  source_code_hash               = data.archive_file.tools.output_base64sha256
  depends_on                     = [aws_iam_role_policy.tools, aws_cloudwatch_log_group.tools]
}

# ---------------------------------------------------------------------------
# Policy engine + Gateway
# ---------------------------------------------------------------------------
resource "aws_bedrockagentcore_policy_engine" "this" {
  name        = "${local.snake}_engine"
  description = "Cedar rules for ${var.name}"
}

data "aws_iam_policy_document" "gateway_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock-agentcore.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:bedrock-agentcore:${local.region}:${local.account_id}:*"]
    }
  }
}

resource "aws_iam_role" "gateway" {
  name               = "${var.name}-gateway-role"
  assume_role_policy = data.aws_iam_policy_document.gateway_assume.json
}

data "aws_iam_policy_document" "gateway" {
  statement {
    sid       = "ReadPolicyEngine"
    actions   = ["bedrock-agentcore:GetPolicyEngine"]
    resources = [aws_bedrockagentcore_policy_engine.this.policy_engine_arn]
  }

  # AuthorizeAction: one tool call. PartiallyAuthorizeActions: which tools to show in tools/list.
  # AWS checks both when the gateway is created and refuses to create it without them.
  statement {
    sid     = "EvaluatePolicies"
    actions = ["bedrock-agentcore:AuthorizeAction", "bedrock-agentcore:PartiallyAuthorizeActions"]
    resources = [
      aws_bedrockagentcore_policy_engine.this.policy_engine_arn,
      "arn:aws:bedrock-agentcore:${local.region}:${local.account_id}:gateway/${var.name}-gateway-*",
    ]
  }

  statement {
    sid       = "InvokeTools"
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.tools.arn]
  }
}

resource "aws_iam_role_policy" "gateway" {
  name   = "gateway"
  role   = aws_iam_role.gateway.id
  policy = data.aws_iam_policy_document.gateway.json
}

resource "time_sleep" "gateway_role" {
  create_duration = "20s"
  triggers        = { policy = md5(data.aws_iam_policy_document.gateway.json) } # wait again when the role changes
  depends_on      = [aws_iam_role_policy.gateway]
}

resource "aws_bedrockagentcore_gateway" "this" {
  name            = "${var.name}-gateway"
  description     = "HR tools, every call checked by Cedar"
  role_arn        = aws_iam_role.gateway.arn
  protocol_type   = "MCP"
  authorizer_type = "CUSTOM_JWT"
  exception_level = "DEBUG" # clear error text while learning; remove for production

  authorizer_configuration {
    custom_jwt_authorizer {
      discovery_url   = "https://cognito-idp.${local.region}.amazonaws.com/${aws_cognito_user_pool.this.id}/.well-known/openid-configuration"
      allowed_clients = coalesce(var.allowed_client_ids, [aws_cognito_user_pool_client.this.id])
    }
  }

  policy_engine_configuration {
    arn  = aws_bedrockagentcore_policy_engine.this.policy_engine_arn
    mode = var.enforcement_mode
  }

  depends_on = [time_sleep.gateway_role]
}

resource "aws_bedrockagentcore_gateway_target" "tools" {
  name               = "hrtools"
  gateway_identifier = aws_bedrockagentcore_gateway.this.gateway_id
  description        = "HR demo tools"

  credential_provider_configuration {
    gateway_iam_role {}
  }

  target_configuration {
    mcp {
      lambda {
        lambda_arn = aws_lambda_function.tools.arn
        tool_schema {
          dynamic "inline_payload" {
            for_each = local.tools
            content {
              name        = inline_payload.key
              description = inline_payload.value.description
              input_schema {
                type = "object"
                dynamic "property" {
                  for_each = inline_payload.value.args
                  content {
                    name        = property.value.name
                    type        = property.value.type
                    description = property.value.description
                    required    = true
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}

# The Cedar schema comes from the gateway's tools, so the target must exist first.
resource "aws_bedrockagentcore_policy" "this" {
  for_each = var.policies

  name             = "${local.snake}_${each.key}" # unique in the whole account, not per engine
  policy_engine_id = aws_bedrockagentcore_policy_engine.this.policy_engine_id
  validation_mode  = "IGNORE_ALL_FINDINGS" # schema errors still fail; a blanket forbid is intended here

  definition {
    cedar {
      statement = replace(each.value, "__GATEWAY__", aws_bedrockagentcore_gateway.this.gateway_arn)
    }
  }

  depends_on = [aws_bedrockagentcore_gateway_target.tools]
}
