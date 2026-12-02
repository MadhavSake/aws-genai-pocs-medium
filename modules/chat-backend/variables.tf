variable "name" {
  description = "Function name."
  type        = string
}

variable "source_dir" {
  description = "Directory containing index.mjs."
  type        = string
}

variable "web_index_file" {
  description = "Optional path to index.html; when set, the function also serves the UI at GET /."
  type        = string
  default     = null
}

variable "url_auth_type" {
  description = "Function URL auth: AWS_IAM (behind CloudFront OAC) or NONE (public, key-protected)."
  type        = string
  default     = "AWS_IAM"

  validation {
    condition     = contains(["AWS_IAM", "NONE"], var.url_auth_type)
    error_message = "url_auth_type must be AWS_IAM or NONE."
  }
}

variable "model_id" {
  description = "Bedrock model ID or inference profile ID passed to the Converse API."
  type        = string
}

variable "foundation_model_id" {
  description = "Underlying foundation model ID (for IAM when model_id is an inference profile)."
  type        = string
}

variable "table_name" {
  type = string
}

variable "table_arn" {
  type = string
}

variable "access_key" {
  description = "Shared key the client must send in the x-poc-key header (lite stack). Empty when another auth layer is used."
  type        = string
  sensitive   = true
  default     = ""
}

variable "create_function_url" {
  description = "Create a Lambda function URL. Disable when API Gateway fronts the function."
  type        = bool
  default     = true
}

variable "extra_environment" {
  description = "Additional environment variables."
  type        = map(string)
  default     = {}
}

variable "extra_policy_json" {
  description = "Additional IAM policy JSON merged into the function role policy."
  type        = string
  default     = ""
}

variable "tracing_mode" {
  description = "X-Ray tracing: PassThrough or Active."
  type        = string
  default     = "PassThrough"
}

variable "kms_key_arn" {
  description = "Optional KMS key for the Lambda log group."
  type        = string
  default     = null
}

variable "system_prompt" {
  type    = string
  default = "You are a helpful assistant. Answer clearly and concisely."
}

variable "max_tokens" {
  description = "Max output tokens per reply (cost guardrail)."
  type        = number
  default     = 512
}

variable "max_turns" {
  description = "How many previous user+assistant pairs are sent back to the model."
  type        = number
  default     = 10
}

variable "max_input_chars" {
  description = "Reject user messages longer than this."
  type        = number
  default     = 2000
}

variable "history_ttl_days" {
  type    = number
  default = 7
}

variable "memory_mb" {
  type    = number
  default = 256
}

variable "timeout_seconds" {
  type    = number
  default = 60
}

variable "log_retention_days" {
  type    = number
  default = 7
}

variable "reserved_concurrency" {
  description = "Cap concurrent executions. Leave null on new accounts with a low concurrency quota."
  type        = number
  default     = null
}
