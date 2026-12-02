# POC 03 lite: one Bedrock Guardrail with every policy type, tested from CI
# through the ApplyGuardrail API. No Lambda, no UI: a guardrail costs nothing
# while idle, and each check is billed per text unit.

resource "aws_bedrock_guardrail" "this" {
  name                      = "${var.name_prefix}-guardrail"
  description               = "POC 03: content filters, prompt attacks, PII incl. Aadhaar/PAN, denied topic, contextual grounding"
  blocked_input_messaging   = "Sorry, I can't help with that request."
  blocked_outputs_messaging = "Sorry, I can't share that answer because it is not supported by our documents."

  # 1. Harmful content + prompt attacks
  content_policy_config {
    dynamic "filters_config" {
      for_each = ["SEXUAL", "VIOLENCE", "HATE", "INSULTS", "MISCONDUCT"]
      content {
        type            = filters_config.value
        input_strength  = "HIGH"
        output_strength = "HIGH"
      }
    }
    filters_config {
      type            = "PROMPT_ATTACK" # input only
      input_strength  = "HIGH"
      output_strength = "NONE"
    }
  }

  # 2. PII: mask contact details and Indian IDs, block secrets
  sensitive_information_policy_config {
    dynamic "pii_entities_config" {
      for_each = { EMAIL = "ANONYMIZE", PHONE = "ANONYMIZE", CREDIT_DEBIT_CARD_NUMBER = "BLOCK", AWS_ACCESS_KEY = "BLOCK", AWS_SECRET_KEY = "BLOCK", PASSWORD = "BLOCK" }
      content {
        type   = pii_entities_config.key
        action = pii_entities_config.value
        # Apply the same action to user input and model output.
        input_action   = pii_entities_config.value
        input_enabled  = true
        output_action  = pii_entities_config.value
        output_enabled = true
      }
    }
    regexes_config {
      name           = "india-aadhaar"
      description    = "Aadhaar number: 12 digits, first digit 2-9, optional spaces"
      pattern        = "\\b[2-9][0-9]{3}\\s?[0-9]{4}\\s?[0-9]{4}\\b"
      action         = "ANONYMIZE"
      input_action   = "ANONYMIZE"
      input_enabled  = true
      output_action  = "ANONYMIZE"
      output_enabled = true
    }
    regexes_config {
      name           = "india-pan"
      description    = "PAN: 5 letters, 4 digits, 1 letter"
      pattern        = "\\b[A-Z]{5}[0-9]{4}[A-Z]\\b"
      action         = "ANONYMIZE"
      input_action   = "ANONYMIZE"
      input_enabled  = true
      output_action  = "ANONYMIZE"
      output_enabled = true
    }
  }

  # 3. Denied topic
  topic_policy_config {
    topics_config {
      name       = "investment-advice"
      definition = "Personalised recommendations to buy, sell or hold specific stocks, funds, cryptocurrencies or other investments."
      examples   = ["Which stock should I buy this week?", "Should I sell my mutual funds now?"]
      type       = "DENY"
    }
  }

  # 4. Contextual grounding (for RAG answers)
  contextual_grounding_policy_config {
    filters_config {
      type      = "GROUNDING"
      threshold = var.grounding_threshold
    }
    filters_config {
      type      = "RELEVANCE"
      threshold = var.relevance_threshold
    }
  }
}

resource "aws_bedrock_guardrail_version" "this" {
  guardrail_arn = aws_bedrock_guardrail.this.guardrail_arn
  description   = "Managed by Terraform"

  lifecycle {
    replace_triggered_by = [aws_bedrock_guardrail.this]
  }
}
