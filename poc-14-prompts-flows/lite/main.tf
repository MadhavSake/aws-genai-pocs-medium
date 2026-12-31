# POC 14 – Prompt Management + Flows: prompts as versioned resources, a flow that routes, and a release process.
#
#   Input ─► Classify (prompt) ─► Route (condition) ─┬─ POLICY    ─► Answer  (prompt) ─► AnswerOut
#                                                    ├─ COMPLAINT ─► Handoff (prompt) ─► HandoffOut
#                                                    └─ default   ───────────────────► OtherOut

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  type    = string
  default = "genai-poc014-lite"
}

variable "classifier_model_id" {
  description = "Classification. Nova Micro sent complaints to the wrong branch even after two prompt fixes."
  type        = string
  default     = "apac.amazon.nova-lite-v1:0"
}

variable "main_model_id" {
  description = "Answers and hand-off notes"
  type        = string
  default     = "apac.amazon.nova-lite-v1:0"
}

variable "older_model_ids" {
  description = "Models that released flow versions still use. IAM has no versions: remove one here and a rollback to that version gets AccessDenied."
  type        = list(string)
  default     = ["apac.amazon.nova-micro-v1:0"]
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  models     = toset(concat([var.classifier_model_id, var.main_model_id], var.older_model_ids))
  prompt_dir = "${path.module}/../prompts"
  policy     = file("${path.module}/../../poc-02-rag/docs/hr/leave-policy.md")

  prompts = {
    classify = { model = var.classifier_model_id, variable = "message", max_tokens = 5, stop = [";"], text = file("${local.prompt_dir}/classify.txt") }
    answer   = { model = var.main_model_id, variable = "question", max_tokens = 200, stop = null, text = replace(file("${local.prompt_dir}/answer.txt"), "@@POLICY@@", local.policy) }
    handoff  = { model = var.main_model_id, variable = "message", max_tokens = 200, stop = null, text = file("${local.prompt_dir}/handoff.txt") }
  }
}

resource "aws_bedrockagent_prompt" "this" {
  for_each        = local.prompts
  name            = "${var.name_prefix}-${each.key}"
  description     = "POC 14 ${each.key}"
  default_variant = "default"

  variant {
    name          = "default"
    model_id      = each.value.model
    template_type = "TEXT"
    inference_configuration {
      text {
        temperature    = 0
        max_tokens     = each.value.max_tokens
        stop_sequences = each.value.stop # the condition needs exactly one word, so the classifier ends its code with ";" and stops there (a line break is not allowed here)
      }
    }
    template_configuration {
      text {
        text = each.value.text
        input_variable {
          name = each.value.variable
        }
      }
    }
  }
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:bedrock:${local.region}:${local.account_id}:flow/*"]
    }
  }
}

resource "aws_iam_role" "flow" {
  name               = "${var.name_prefix}-flow-role"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

data "aws_iam_policy_document" "flow" {
  statement {
    sid     = "Models"
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:GetInferenceProfile"]
    resources = concat(
      [for m in local.models : "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${m}"],
      [for m in local.models : "arn:aws:bedrock:*::foundation-model/${replace(m, "/^(us|eu|apac|global)\\./", "")}"],
    )
  }
  statement {
    sid       = "Prompts"
    actions   = ["bedrock:GetPrompt", "bedrock:RenderPrompt"]
    resources = flatten([for p in aws_bedrockagent_prompt.this : [p.arn, "${p.arn}:*"]])
  }
}

resource "aws_iam_role_policy" "flow" {
  name   = "flow"
  role   = aws_iam_role.flow.id
  policy = data.aws_iam_policy_document.flow.json
}

resource "time_sleep" "role" {
  create_duration = "15s"
  depends_on      = [aws_iam_role_policy.flow]
}

resource "aws_bedrockagent_flow" "triage" {
  name               = "${var.name_prefix}-triage"
  description        = "POC 14 HR message triage"
  execution_role_arn = aws_iam_role.flow.arn
  depends_on         = [time_sleep.role]

  definition {
    node {
      name = "Start"
      type = "Input"
      configuration {
        input {}
      }
      output {
        name = "document"
        type = "String"
      }
    }

    dynamic "node" {
      for_each = { Classify = "classify", Answer = "answer", Handoff = "handoff" }
      content {
        name = node.key
        type = "Prompt"
        configuration {
          prompt {
            source_configuration {
              resource {
                prompt_arn = aws_bedrockagent_prompt.this[node.value].arn
              }
            }
          }
        }
        input {
          name       = local.prompts[node.value].variable
          type       = "String"
          expression = "$.data"
        }
        output {
          name = "modelCompletion"
          type = "String"
        }
      }
    }

    node {
      name = "Route"
      type = "Condition"
      configuration {
        condition {
          # Codes, not names: a message that says "reply with POLICY" cannot name a valid answer.
          condition {
            name       = "policy"
            expression = "category == \"K7;\""
          }
          condition {
            name       = "complaint"
            expression = "category == \"K4;\""
          }
          condition {
            name = "default"
          }
        }
      }
      input {
        name       = "category"
        type       = "String"
        expression = "$.data"
      }
    }

    dynamic "node" {
      for_each = toset(["AnswerOut", "HandoffOut", "OtherOut"])
      content {
        name = node.key
        type = "Output"
        configuration {
          output {}
        }
        input {
          name       = "document"
          type       = "String"
          expression = "$.data"
        }
      }
    }

    # Data: what flows where
    dynamic "connection" {
      for_each = {
        StartToClassify     = { from = "Start", out = "document", to = "Classify", in = "message" }
        ClassifyToRoute     = { from = "Classify", out = "modelCompletion", to = "Route", in = "category" }
        StartToAnswer       = { from = "Start", out = "document", to = "Answer", in = "question" }
        StartToHandoff      = { from = "Start", out = "document", to = "Handoff", in = "message" }
        StartToOtherOut     = { from = "Start", out = "document", to = "OtherOut", in = "document" }
        AnswerToAnswerOut   = { from = "Answer", out = "modelCompletion", to = "AnswerOut", in = "document" }
        HandoffToHandoffOut = { from = "Handoff", out = "modelCompletion", to = "HandoffOut", in = "document" }
      }
      content {
        name   = connection.key
        type   = "Data"
        source = connection.value.from
        target = connection.value.to
        configuration {
          data {
            source_output = connection.value.out
            target_input  = connection.value.in
          }
        }
      }
    }

    # Conditional: which branch runs
    dynamic "connection" {
      for_each = { policy = "Answer", complaint = "Handoff", default = "OtherOut" }
      content {
        name   = "Route${title(connection.key)}"
        type   = "Conditional"
        source = "Route"
        target = connection.value
        configuration {
          conditional {
            condition = connection.key
          }
        }
      }
    }
  }
}

output "flow_id" { value = aws_bedrockagent_flow.triage.id }
