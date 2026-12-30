variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack."
  type        = string
  default     = "genai-poc09-lite"
}

# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------
variable "model_id" {
  description = "RAG generation model: system inference profile ID. Managed mode (RetrieveAndGenerate) uses it directly; custom mode uses an application inference profile copied from it."
  type        = string
  default     = "apac.amazon.nova-micro-v1:0"
}

variable "foundation_model_id" {
  description = "Foundation model behind model_id (used for IAM)."
  type        = string
  default     = "amazon.nova-micro-v1:0"
}

variable "judge_model_id" {
  description = "Judge model for the evaluation: system inference profile ID. A stronger model than the one being judged."
  type        = string
  default     = "apac.amazon.nova-lite-v1:0"
}

variable "judge_foundation_model_id" {
  type    = string
  default = "amazon.nova-lite-v1:0"
}

variable "embedding_model_id" {
  type    = string
  default = "amazon.titan-embed-text-v2:0"
}

variable "embedding_dimensions" {
  type    = number
  default = 1024
}

variable "chunk_max_tokens" {
  type    = number
  default = 300
}

variable "chunk_overlap_percentage" {
  type    = number
  default = 20
}

variable "number_of_results" {
  type    = number
  default = 5
}

variable "max_tokens" {
  type    = number
  default = 512
}

# ---------------------------------------------------------------------------
# Prices for the cost estimate (USD per 1M tokens, on-demand). These are
# inputs, not live prices: check https://aws.amazon.com/bedrock/pricing/ for
# your Region and inference profile before you trust the numbers.
# ---------------------------------------------------------------------------
variable "price_in_per_1m" {
  description = "Generation model input price, USD per 1M tokens."
  type        = number
  default     = 0.035
}

variable "price_out_per_1m" {
  description = "Generation model output price, USD per 1M tokens."
  type        = number
  default     = 0.14
}

variable "judge_price_in_per_1m" {
  type    = number
  default = 0.06
}

variable "judge_price_out_per_1m" {
  type    = number
  default = 0.24
}

# ---------------------------------------------------------------------------
# Alarms
# ---------------------------------------------------------------------------
variable "cost_alarm_usd_per_hour" {
  description = "Alarm when the estimated model cost (custom answers + judge) in one hour is above this."
  type        = number
  default     = 0.05
}

variable "eval_pass_rate_alarm" {
  description = "Alarm when the custom-mode evaluation pass rate drops below this (0-1)."
  type        = number
  default     = 0.8
}

variable "log_retention_days" {
  type    = number
  default = 7
}

variable "reserved_concurrency" {
  type    = number
  default = null
}
