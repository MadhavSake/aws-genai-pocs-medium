variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack. Must match the deploy role's genai-poc0* pattern."
  type        = string
  default     = "genai-poc07-lite"
}

variable "incoming_expiry_days" {
  description = "Days before raw uploads under incoming/ are deleted. They contain unmasked personal data."
  type        = number
  default     = 1
}

variable "results_expiry_days" {
  description = "Days before extracted Textract output under results/ is deleted."
  type        = number
  default     = 7
}

variable "record_ttl_days" {
  description = "Days before a processed document record expires from DynamoDB."
  type        = number
  default     = 30
}

variable "log_retention_days" {
  type    = number
  default = 7
}

variable "pii_min_score" {
  description = "Minimum Comprehend confidence for a PII entity to be masked."
  type        = number
  default     = 0.5
}
