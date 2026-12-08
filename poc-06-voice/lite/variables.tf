variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack. Must match the deploy role's genai-poc0* pattern."
  type        = string
  default     = "genai-poc06-lite"
}

variable "model_id" {
  description = "Bedrock inference profile used to understand the transcript (intent + dates)."
  type        = string
  default     = "apac.amazon.nova-lite-v1:0"
}

variable "foundation_model_id" {
  description = "Foundation model behind model_id (used for IAM)."
  type        = string
  default     = "amazon.nova-lite-v1:0"
}

variable "polly_voice" {
  description = "Bilingual Polly voice (Indian English + Hindi). Neural engine; falls back to Aditi (standard) if neural fails."
  type        = string
  default     = "Kajal"
}

variable "audio_expiry_days" {
  description = "Safety net: days before any object in the bucket is deleted. The pipeline already deletes the recording and transcript after use."
  type        = number
  default     = 1
}

variable "record_ttl_days" {
  description = "Days before a voice request record (transcript, reply text) expires from DynamoDB."
  type        = number
  default     = 1
}

variable "log_retention_days" {
  type    = number
  default = 7
}

variable "demo_employees" {
  description = "Seed data for the fictional HR system (same as POC 04). Profiles are reset to these values on every apply."
  type = map(object({
    name           = string
    manager        = string
    annual_balance = number
    sick_balance   = number
  }))
  default = {
    E1001 = { name = "Asha Kulkarni", manager = "Vikram Joshi", annual_balance = 14, sick_balance = 10 }
    E1002 = { name = "Rohan Deshpande", manager = "Vikram Joshi", annual_balance = 3, sick_balance = 12 }
    E1003 = { name = "Meera Iyer", manager = "Sunita Patil", annual_balance = 22, sick_balance = 12 }
  }

  validation {
    condition     = alltrue([for id in keys(var.demo_employees) : can(regex("^E[0-9]{4}$", id))])
    error_message = "Employee IDs must look like E1001."
  }
}
