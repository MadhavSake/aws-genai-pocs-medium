variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack. Must match the deploy role's genai-poc0* pattern."
  type        = string
  default     = "genai-poc07-lite"
}

variable "model_id" {
  description = "Bedrock inference profile that writes the SQL and the one-line answer."
  type        = string
  default     = "apac.amazon.nova-lite-v1:0"
}

variable "foundation_model_id" {
  description = "Foundation model behind model_id (used for IAM)."
  type        = string
  default     = "amazon.nova-lite-v1:0"
}

variable "log_retention_days" {
  type    = number
  default = 7
}
