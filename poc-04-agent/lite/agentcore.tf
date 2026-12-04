# Amazon Bedrock AgentCore: Memory, Gateway (MCP) + Lambda target, Runtime.
#
#   Runtime role ──InvokeGateway (SigV4)──► Gateway (AWS_IAM) ──gateway role──► tools Lambda
#        │
#        ├─ bedrock:InvokeModel (Nova Lite profile)   ├─ bedrock:Retrieve (knowledge base)
#        └─ AgentCore Memory events (conversation history per session)
#
# The agent code is a zip built by scripts/build.sh (linux/arm64 wheels) and
# uploaded under a content hash, so the runtime is updated only when the code changes.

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
# Memory: short-term conversation history (no long-term strategies in lite)
# ---------------------------------------------------------------------------
# Optional: CreateMemory is blocked on this new account ("Contact customer
# support"), like Bedrock model access. Without it the agent keeps history only
# inside the runtime session.
resource "aws_bedrockagentcore_memory" "hr" {
  count = var.enable_memory ? 1 : 0

  name                  = "${local.name_snake}_memory"
  description           = "POC 04: HR assistant conversation history"
  event_expiry_duration = var.memory_event_expiry_days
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
  description     = "POC 04: HR tools for the Sahyadri HR agent"
  role_arn        = aws_iam_role.gateway.arn
  authorizer_type = "AWS_IAM"
  protocol_type   = "MCP"

  depends_on = [time_sleep.gateway_role]
}

# Tool descriptions are part of the agent's prompt: they tell the model when
# to use each tool. employee_id is in the schema but always set by agent code.
resource "aws_bedrockagentcore_gateway_target" "hr_tools" {
  name               = "hrtools"
  gateway_identifier = aws_bedrockagentcore_gateway.hr.gateway_id
  description        = "Leave balance, policy check and leave application (DynamoDB demo HR system)"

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
                description = "Set by the system. Leave empty."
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
                description = "Set by the system. Leave empty."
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
          inline_payload {
            name        = "apply_leave"
            description = "Submits a leave application after check_leave_request passed for the same dates. The employee confirms in the app first. Returns the request ID and status, or why nothing was submitted."
            input_schema {
              type = "object"
              property {
                name        = "employee_id"
                type        = "string"
                description = "Set by the system. Leave empty."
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
                description = "Last day of leave (inclusive), YYYY-MM-DD"
                required    = true
              }
              property {
                name        = "reason"
                type        = "string"
                description = "Short reason given by the employee (optional)"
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
    resources = ["arn:aws:logs:${local.region}:${local.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*"]
  }

  statement {
    sid       = "LogGroupsList"
    actions   = ["logs:DescribeLogGroups"]
    resources = ["arn:aws:logs:${local.region}:${local.account_id}:log-group:*"]
  }

  statement {
    sid       = "Traces"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "xray:GetSamplingRules", "xray:GetSamplingTargets"]
    resources = ["*"]
  }

  statement {
    sid       = "Metrics"
    actions   = ["cloudwatch:PutMetricData"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "cloudwatch:namespace"
      values   = ["bedrock-agentcore"]
    }
  }

  statement {
    sid     = "WorkloadIdentity"
    actions = ["bedrock-agentcore:GetWorkloadAccessToken", "bedrock-agentcore:GetWorkloadAccessTokenForJWT", "bedrock-agentcore:GetWorkloadAccessTokenForUserId"]
    resources = [
      "arn:aws:bedrock-agentcore:${local.region}:${local.account_id}:workload-identity-directory/default",
      "arn:aws:bedrock-agentcore:${local.region}:${local.account_id}:workload-identity-directory/default/workload-identity/${local.name_snake}_hr_agent-*",
    ]
  }

  # Cross-Region inference profile: the profile plus the foundation model in
  # every Region it may route to.
  statement {
    sid     = "Model"
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = [
      "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.agent_model_id}",
      "arn:aws:bedrock:*::foundation-model/${var.agent_foundation_model_id}",
    ]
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

  dynamic "statement" {
    for_each = aws_bedrockagentcore_memory.hr
    content {
      sid = "Memory"
      actions = [
        "bedrock-agentcore:CreateEvent",
        "bedrock-agentcore:GetEvent",
        "bedrock-agentcore:ListEvents",
        "bedrock-agentcore:DeleteEvent",
        "bedrock-agentcore:ListSessions",
        "bedrock-agentcore:GetMemory",
      ]
      resources = [statement.value.arn]
    }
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

resource "aws_bedrockagentcore_agent_runtime" "hr" {
  agent_runtime_name = "${local.name_snake}_hr_agent"
  description        = "POC 04: Sahyadri HR assistant (Strands)"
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

  network_configuration {
    network_mode = "PUBLIC"
  }

  lifecycle_configuration {
    idle_runtime_session_timeout = var.runtime_idle_timeout_seconds
    max_lifetime                 = var.runtime_max_lifetime_seconds
  }

  environment_variables = merge(
    {
      MODEL_ID          = var.agent_model_id
      GATEWAY_URL       = aws_bedrockagentcore_gateway.hr.gateway_url
      KNOWLEDGE_BASE_ID = module.kb.knowledge_base_id
      NUMBER_OF_RESULTS = tostring(var.number_of_results)
      MAX_TOKENS        = tostring(var.max_tokens)
    },
    var.enable_memory ? { MEMORY_ID = aws_bedrockagentcore_memory.hr[0].id } : {},
  )

  depends_on = [time_sleep.runtime_role, aws_bedrockagentcore_gateway_target.hr_tools]
}
