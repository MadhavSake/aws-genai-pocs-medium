# AgentCore: code bucket, Gateway (MCP, IAM) + Lambda target, Runtime with three agents.

# ---------------------------------------------------------------------------
# Agent code bucket + package
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "agent_code" {
  bucket        = "${var.name_prefix}-agent-code-${local.account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "agent_code" {
  bucket                  = aws_s3_bucket.agent_code.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "agent_code" {
  bucket = aws_s3_bucket.agent_code.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# fileexists(): CI runs validate without building the package.
resource "aws_s3_object" "agent_code" {
  bucket = aws_s3_bucket.agent_code.id
  key    = "agent/${fileexists(local.agent_zip) ? filemd5(local.agent_zip) : "not-built"}.zip"
  source = local.agent_zip
  etag   = fileexists(local.agent_zip) ? filemd5(local.agent_zip) : null
}

# ---------------------------------------------------------------------------
# Gateway: the HR tools as MCP tools, callable only with IAM (SigV4)
# ---------------------------------------------------------------------------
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
      values   = ["arn:aws:bedrock-agentcore:${local.region}:${local.account_id}:gateway/*"]
    }
  }
}

resource "aws_iam_role" "gateway" {
  name               = "${var.name_prefix}-gateway-role"
  assume_role_policy = data.aws_iam_policy_document.gateway_assume.json
}

data "aws_iam_policy_document" "gateway" {
  statement {
    sid       = "InvokeTools"
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.tools.arn]
  }
}

resource "aws_iam_role_policy" "gateway" {
  name   = "${var.name_prefix}-gateway-policy"
  role   = aws_iam_role.gateway.id
  policy = data.aws_iam_policy_document.gateway.json
}

resource "time_sleep" "gateway_role" {
  create_duration = "15s"
  depends_on      = [aws_iam_role_policy.gateway]
}

resource "aws_bedrockagentcore_gateway" "hr" {
  name            = "${var.name_prefix}-gateway"
  description     = "POC 10: read-only HR tools for the leave agent"
  role_arn        = aws_iam_role.gateway.arn
  authorizer_type = "AWS_IAM"
  protocol_type   = "MCP"

  depends_on = [time_sleep.gateway_role]
}

# Tool descriptions are part of the agent's prompt: they tell the model when
# to use each tool. employee_id is in the schema but always set by agent code.
# The target name has no hyphen: Nova fails on tool names with one (POC 04).
resource "aws_bedrockagentcore_gateway_target" "hr_tools" {
  name               = "hrtools"
  gateway_identifier = aws_bedrockagentcore_gateway.hr.gateway_id
  description        = "Leave balance and leave check (DynamoDB demo HR system)"

  credential_provider_configuration {
    gateway_iam_role {}
  }

  target_configuration {
    mcp {
      lambda {
        lambda_arn = aws_lambda_function.tools.arn
        tool_schema {
          inline_payload {
            name        = "get_leave_balance"
            description = "Returns the employee's annual and sick leave balances (working days), upcoming leave requests with status, and today's date."
            input_schema {
              type = "object"
              property {
                name        = "employee_id"
                type        = "string"
                description = "ID of the signed-in employee, for example E1001."
                required    = true
              }
            }
          }
          inline_payload {
            name        = "check_leave_request"
            description = "Checks a proposed leave against company rules (balance, 14 days' notice for annual leave over 5 working days, overlaps, weekends) without submitting it. Returns allowed, working_days, balance_after, violations and notes."
            input_schema {
              type = "object"
              property {
                name        = "employee_id"
                type        = "string"
                description = "ID of the signed-in employee, for example E1001."
                required    = true
              }
              property {
                name        = "leave_type"
                type        = "string"
                description = "annual or sick"
                required    = true
              }
              property {
                name        = "start_date"
                type        = "string"
                description = "First day of leave, YYYY-MM-DD"
                required    = true
              }
              property {
                name        = "end_date"
                type        = "string"
                description = "Last day of leave (inclusive), YYYY-MM-DD. Same as start_date for one day."
                required    = true
              }
            }
          }
        }
      }
    }
  }
}

# ---------------------------------------------------------------------------
# Runtime: execution role + the agent
# ---------------------------------------------------------------------------
data "aws_iam_policy_document" "runtime_assume" {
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

resource "aws_iam_role" "runtime" {
  name               = "${var.name_prefix}-runtime-role"
  assume_role_policy = data.aws_iam_policy_document.runtime_assume.json
}

data "aws_iam_policy_document" "runtime" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogGroup", "logs:DescribeLogStreams", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${local.region}:${local.account_id}:log-group:/aws/bedrock-agentcore/runtimes/${local.name_snake}_*"]
  }

  statement {
    sid       = "LogGroupsList"
    actions   = ["logs:DescribeLogGroups"]
    resources = ["arn:aws:logs:${local.region}:${local.account_id}:log-group:*"]
  }

  statement {
    sid     = "WorkloadIdentity"
    actions = ["bedrock-agentcore:GetWorkloadAccessToken", "bedrock-agentcore:GetWorkloadAccessTokenForJWT", "bedrock-agentcore:GetWorkloadAccessTokenForUserId"]
    resources = [
      "arn:aws:bedrock-agentcore:${local.region}:${local.account_id}:workload-identity-directory/default",
      "arn:aws:bedrock-agentcore:${local.region}:${local.account_id}:workload-identity-directory/default/workload-identity/${local.name_snake}_hr_team-*",
    ]
  }

  # The three application profiles, the system profile behind them, and the
  # foundation model in every Region it may route to.
  statement {
    sid     = "Model"
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = concat(
      [for p in aws_bedrock_inference_profile.agent : p.arn],
      [
        "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.agent_model_id}",
        "arn:aws:bedrock:*::foundation-model/${var.agent_foundation_model_id}",
      ],
    )
  }

  statement {
    sid       = "KnowledgeBase"
    actions   = ["bedrock:Retrieve"]
    resources = [module.kb.knowledge_base_arn]
  }

  statement {
    sid       = "Gateway"
    actions   = ["bedrock-agentcore:InvokeGateway"]
    resources = [aws_bedrockagentcore_gateway.hr.gateway_arn]
  }

  statement {
    sid       = "AgentCode"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.agent_code.arn}/*"]
  }
}

resource "aws_iam_role_policy" "runtime" {
  name   = "${var.name_prefix}-runtime-policy"
  role   = aws_iam_role.runtime.id
  policy = data.aws_iam_policy_document.runtime.json
}

resource "time_sleep" "runtime_role" {
  create_duration = "15s"
  depends_on      = [aws_iam_role_policy.runtime]
}

resource "aws_bedrockagentcore_agent_runtime" "team" {
  agent_runtime_name = "${local.name_snake}_hr_team"
  description        = "POC 10: supervisor + leave agent + policy agent (Strands)"
  role_arn           = aws_iam_role.runtime.arn

  agent_runtime_artifact {
    code_configuration {
      entry_point = ["main.py"]
      runtime     = "PYTHON_3_13"
      code {
        s3 {
          bucket = aws_s3_object.agent_code.bucket
          prefix = aws_s3_object.agent_code.key
        }
      }
    }
  }

  # Callers need IAM permission (SigV4): there is no public URL in this stack.
  network_configuration {
    network_mode = "PUBLIC"
  }

  lifecycle_configuration {
    idle_runtime_session_timeout = var.runtime_idle_timeout_seconds
    max_lifetime                 = var.runtime_max_lifetime_seconds
  }

  environment_variables = {
    PROFILE_SUPERVISOR   = aws_bedrock_inference_profile.agent["supervisor"].arn
    PROFILE_LEAVE_AGENT  = aws_bedrock_inference_profile.agent["leave_agent"].arn
    PROFILE_POLICY_AGENT = aws_bedrock_inference_profile.agent["policy_agent"].arn
    MODEL_FAMILY         = strcontains(var.agent_model_id, "nova") ? "nova" : "other"
    GATEWAY_URL          = aws_bedrockagentcore_gateway.hr.gateway_url
    KNOWLEDGE_BASE_ID    = module.kb.knowledge_base_id
    NUMBER_OF_RESULTS    = tostring(var.number_of_results)
    MAX_TOKENS           = tostring(var.max_tokens)
  }

  depends_on = [time_sleep.runtime_role, aws_bedrockagentcore_gateway_target.hr_tools]
}
