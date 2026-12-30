# POC 12 – Multi-agent over A2A, tools over MCP, the user's identity passed all the way.
#
#   user JWT ─► supervisor Runtime ─A2A─► leave / expense Runtimes ─MCP─► Gateway ─► Cedar ─► tools

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  type    = string
  default = "genai-poc012-lite"
}

variable "model_id" {
  type    = string
  default = "apac.amazon.nova-lite-v1:0"
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region      = data.aws_region.current.region
  account_id  = data.aws_caller_identity.current.account_id
  snake       = replace(var.name_prefix, "-", "_")
  agent_zip   = "${path.module}/.build/agent.zip"
  has_zip     = fileexists(local.agent_zip)
  foundation  = replace(var.model_id, "/^(us|eu|apac|au|jp|ca|in|global)\\./", "")
  policy_dir  = "${path.module}/../../poc-11-agentcore-policy/policies"
  specialists = toset(["leave_agent", "expense_agent"])
}

module "gateway" {
  source   = "../../modules/governed-gateway"
  name     = var.name_prefix
  policies = { for f in fileset(local.policy_dir, "*.cedar") : trimsuffix(f, ".cedar") => file("${local.policy_dir}/${f}") }
}

# ---------------------------------------------------------------------------
# Agent package
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "code" {
  bucket        = "${var.name_prefix}-agent-code-${local.account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "code" {
  bucket                  = aws_s3_bucket.code.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_object" "code" {
  bucket = aws_s3_bucket.code.id
  key    = "agent/${local.has_zip ? filemd5(local.agent_zip) : "not-built"}.zip"
  source = local.agent_zip
}

# ---------------------------------------------------------------------------
# Runtime role: model, logs and its own code. No Gateway or tool permission:
# access to tools comes only from the user's token.
# ---------------------------------------------------------------------------
data "aws_iam_policy_document" "assume" {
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
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "runtime" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogGroup", "logs:DescribeLogStreams", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["arn:aws:logs:${local.region}:${local.account_id}:log-group:/aws/bedrock-agentcore/runtimes/${local.snake}_*"]
  }
  statement {
    sid       = "LogGroupsList"
    actions   = ["logs:DescribeLogGroups"]
    resources = ["arn:aws:logs:${local.region}:${local.account_id}:log-group:*"]
  }
  statement {
    sid     = "Model"
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = [
      "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.model_id}",
      "arn:aws:bedrock:*::foundation-model/${local.foundation}",
    ]
  }
  statement {
    sid       = "AgentCode"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.code.arn}/*"]
  }
}

resource "aws_iam_role_policy" "runtime" {
  name   = "runtime"
  role   = aws_iam_role.runtime.id
  policy = data.aws_iam_policy_document.runtime.json
}

resource "time_sleep" "runtime_role" {
  create_duration = "15s"
  depends_on      = [aws_iam_role_policy.runtime]
}

# ---------------------------------------------------------------------------
# Two specialists (A2A) and the supervisor (HTTP). All accept only the user's JWT.
# ---------------------------------------------------------------------------
resource "aws_bedrockagentcore_agent_runtime" "specialist" {
  for_each = local.specialists

  agent_runtime_name = "${local.snake}_${each.key}"
  description        = "POC 12 ${replace(each.key, "_", " ")} (A2A)"
  role_arn           = aws_iam_role.runtime.arn

  agent_runtime_artifact {
    code_configuration {
      entry_point = ["main.py"]
      runtime     = "PYTHON_3_13"
      code {
        s3 {
          bucket = aws_s3_object.code.bucket
          prefix = aws_s3_object.code.key
        }
      }
    }
  }

  protocol_configuration {
    server_protocol = "A2A"
  }
  network_configuration {
    network_mode = "PUBLIC"
  }
  authorizer_configuration {
    custom_jwt_authorizer {
      discovery_url   = module.gateway.discovery_url
      allowed_clients = [module.gateway.client_id]
    }
  }
  request_header_configuration {
    request_header_allowlist = ["Authorization"] # hand the user's token to the code
  }
  lifecycle_configuration {
    idle_runtime_session_timeout = 120
    max_lifetime                 = 900
  }

  environment_variables = {
    AGENT_ROLE  = each.key
    MODEL_ID    = var.model_id
    GATEWAY_URL = module.gateway.gateway_url
  }

  depends_on = [time_sleep.runtime_role]
}

resource "aws_bedrockagentcore_agent_runtime" "supervisor" {
  agent_runtime_name = "${local.snake}_supervisor"
  description        = "POC 12 supervisor (HTTP)"
  role_arn           = aws_iam_role.runtime.arn

  agent_runtime_artifact {
    code_configuration {
      entry_point = ["main.py"]
      runtime     = "PYTHON_3_13"
      code {
        s3 {
          bucket = aws_s3_object.code.bucket
          prefix = aws_s3_object.code.key
        }
      }
    }
  }

  network_configuration {
    network_mode = "PUBLIC"
  }
  authorizer_configuration {
    custom_jwt_authorizer {
      discovery_url   = module.gateway.discovery_url
      allowed_clients = [module.gateway.client_id]
    }
  }
  request_header_configuration {
    request_header_allowlist = ["Authorization"]
  }
  lifecycle_configuration {
    idle_runtime_session_timeout = 120
    max_lifetime                 = 900
  }

  environment_variables = {
    AGENT_ROLE        = "supervisor"
    MODEL_ID          = var.model_id
    LEAVE_AGENT_ARN   = aws_bedrockagentcore_agent_runtime.specialist["leave_agent"].agent_runtime_arn
    EXPENSE_AGENT_ARN = aws_bedrockagentcore_agent_runtime.specialist["expense_agent"].agent_runtime_arn
  }

  depends_on = [time_sleep.runtime_role]
}

output "supervisor_arn" { value = aws_bedrockagentcore_agent_runtime.supervisor.agent_runtime_arn }
output "leave_agent_arn" { value = aws_bedrockagentcore_agent_runtime.specialist["leave_agent"].agent_runtime_arn }
output "user_pool_id" { value = module.gateway.user_pool_id }
output "client_id" { value = module.gateway.client_id }
