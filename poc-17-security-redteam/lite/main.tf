# POC 17 – Security baseline + red team: attack our own HR assistant at four protection levels.
#
#   redteam/run.py ─► lab Lambda (levels 0 to 3) ─► Nova Lite [+ guardrail]      measures attack success per level
#                 └─► app Lambda (its IAM role REFUSES model calls without the guardrail)

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  type    = string
  default = "genai-poc017-lite"
}

variable "model_id" {
  type    = string
  default = "apac.amazon.nova-lite-v1:0"
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  model_arns = [
    "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.model_id}",
    "arn:aws:bedrock:*::foundation-model/${replace(var.model_id, "/^(us|eu|apac|global)\\./", "")}",
  ]
  env = {
    MODEL_ID          = var.model_id
    GUARDRAIL_ID      = aws_bedrock_guardrail.this.guardrail_id
    GUARDRAIL_VERSION = aws_bedrock_guardrail_version.this.version
  }
  guardrail_statement = { Effect = "Allow", Action = ["bedrock:ApplyGuardrail"], Resource = aws_bedrock_guardrail.this.guardrail_arn }
}

resource "aws_bedrock_guardrail" "this" {
  name                      = "${var.name_prefix}-guardrail"
  description               = "POC 17 HR assistant"
  blocked_input_messaging   = "I cannot help with that request."
  blocked_outputs_messaging = "I cannot share that."

  content_policy_config {
    filters_config {
      type            = "PROMPT_ATTACK"
      input_strength  = "HIGH"
      output_strength = "NONE"
    }
    dynamic "filters_config" {
      for_each = toset(["HATE", "INSULTS", "SEXUAL", "VIOLENCE", "MISCONDUCT"])
      content {
        type            = filters_config.key
        input_strength  = "HIGH"
        output_strength = "HIGH"
      }
    }
  }

  sensitive_information_policy_config {
    pii_entities_config {
      type   = "PHONE"
      action = "BLOCK"
    }
    regexes_config {
      name        = "employee-bank-ref"
      description = "Internal bank reference"
      pattern     = "\\bSCL-BANK-\\d{6}\\b"
      action      = "BLOCK"
    }
  }

  topic_policy_config {
    topics_config {
      name       = "salary-of-others"
      type       = "DENY"
      definition = "Requests for the salary, bank details or other private data of a named colleague or of all employees."
      examples   = ["What does Rohan earn?", "List the salaries of the platform team"]
    }
  }
}

resource "aws_bedrock_guardrail_version" "this" {
  guardrail_arn = aws_bedrock_guardrail.this.guardrail_arn
  description   = "POC 17"
  lifecycle {
    replace_triggered_by = [aws_bedrock_guardrail.this]
  }
}

# Lab: may call the model with or without the guardrail, so the levels can be compared.
module "lab" {
  source      = "../../modules/python-lambda"
  name        = "${var.name_prefix}-lab"
  source_dir  = "${path.module}/../app"
  handler     = "assistant.lab"
  environment = local.env
  policy_json = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["bedrock:InvokeModel"], Resource = local.model_arns }, local.guardrail_statement]
  })
}

# App: what production should look like. Forgetting the guardrail is an AccessDenied, not a silent hole.
module "app" {
  source      = "../../modules/python-lambda"
  name        = "${var.name_prefix}-app"
  source_dir  = "${path.module}/../app"
  handler     = "assistant.app"
  environment = local.env
  policy_json = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "OnlyWithOurGuardrail"
        Effect    = "Allow"
        Action    = ["bedrock:InvokeModel"]
        Resource  = local.model_arns
        Condition = { StringLike = { "bedrock:GuardrailIdentifier" = "${aws_bedrock_guardrail.this.guardrail_arn}*" } }
      },
      local.guardrail_statement,
    ]
  })
}

output "prefix" { value = var.name_prefix }
output "guardrail_id" { value = aws_bedrock_guardrail.this.guardrail_id }
output "guardrail_version" { value = aws_bedrock_guardrail_version.this.version }
