variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack."
  type        = string
  default     = "genai-poc01-lite"
}

variable "enable_cloudfront" {
  description = "Put CloudFront + S3 in front of the function. New accounts must be verified by AWS before they can create CloudFront distributions."
  type        = bool
  default     = false
}

variable "model_id" {
  description = "Model or inference profile ID used by the Converse API. Verify with: aws bedrock list-inference-profiles --region ap-south-1"
  type        = string
  default     = "apac.amazon.nova-micro-v1:0"
}

variable "foundation_model_id" {
  description = "Foundation model behind model_id (used for IAM)."
  type        = string
  default     = "amazon.nova-micro-v1:0"
}

variable "system_prompt" {
  type    = string
  default = "You are a helpful assistant. Answer clearly and concisely."
}

variable "max_tokens" {
  description = "Max output tokens per reply."
  type        = number
  default     = 512
}

variable "max_turns" {
  description = "Previous user+assistant pairs sent to the model."
  type        = number
  default     = 10
}

variable "history_ttl_days" {
  description = "Chat history is deleted automatically after this many days."
  type        = number
  default     = 7
}

variable "log_retention_days" {
  type    = number
  default = 7
}

variable "reserved_concurrency" {
  description = "Optional cap on concurrent Lambda executions. Leave null on new accounts."
  type        = number
  default     = null
}
