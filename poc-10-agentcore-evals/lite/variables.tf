variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource. genai-poc010 (not genai-poc10): the EKS POC owns genai-poc10*, and the deploy role manages genai-poc0*."
  type        = string
  default     = "genai-poc010-lite"

  validation {
    condition     = startswith(var.name_prefix, "genai-poc0")
    error_message = "The deploy role only manages genai-poc0*."
  }
}

variable "agent_model_id" {
  description = "System inference profile the three application profiles are copied from."
  type        = string
  default     = "apac.amazon.nova-lite-v1:0"
}

variable "agent_foundation_model_id" {
  description = "Foundation model behind agent_model_id (used for IAM)."
  type        = string
  default     = "amazon.nova-lite-v1:0"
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
  default = 4
}

variable "max_tokens" {
  description = "Max output tokens per model call."
  type        = number
  default     = 800
}

variable "runtime_idle_timeout_seconds" {
  description = "An idle session ends after this long. The evaluation also stops its sessions itself."
  type        = number
  default     = 120
}

variable "runtime_max_lifetime_seconds" {
  type    = number
  default = 900
}

variable "demo_employees" {
  description = "Fictional HR data. The expected answers in evals/dataset.json depend on these numbers."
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
}

variable "log_retention_days" {
  type    = number
  default = 7
}
