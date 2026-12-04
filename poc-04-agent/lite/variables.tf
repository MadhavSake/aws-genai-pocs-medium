variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack (the deploy role only manages genai-poc0*)."
  type        = string
  default     = "genai-poc04-lite"
}

variable "agent_model_id" {
  description = "Model the Strands agent calls (Converse): an inference profile ID. Verify with: aws bedrock list-inference-profiles --region ap-south-1"
  type        = string
  default     = "apac.amazon.nova-lite-v1:0"
}

variable "agent_foundation_model_id" {
  description = "Foundation model behind agent_model_id (used for IAM)."
  type        = string
  default     = "amazon.nova-lite-v1:0"
}

variable "embedding_model_id" {
  description = "Embedding model used by the knowledge base."
  type        = string
  default     = "amazon.titan-embed-text-v2:0"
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
  description = "Knowledge base chunks returned per search_policies call."
  type        = number
  default     = 4
}

variable "max_tokens" {
  description = "Max output tokens per model call."
  type        = number
  default     = 1024
}

variable "enable_memory" {
  description = "Create AgentCore Memory for conversation history. Off while CreateMemory is blocked for this account."
  type        = bool
  default     = false
}

variable "memory_event_expiry_days" {
  description = "How long AgentCore Memory keeps conversation events (7-365 days)."
  type        = number
  default     = 7
}

variable "runtime_idle_timeout_seconds" {
  description = "An idle runtime session (and a pending confirmation in it) ends after this long."
  type        = number
  default     = 900
}

variable "runtime_max_lifetime_seconds" {
  description = "Maximum lifetime of one runtime session."
  type        = number
  default     = 3600
}

variable "demo_employees" {
  description = "Seed data for the fictional HR system. Profiles are reset to these values on every apply."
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

variable "log_retention_days" {
  type    = number
  default = 7
}

variable "reserved_concurrency" {
  description = "Optional cap on concurrent chat Lambda executions. Leave null on new accounts."
  type        = number
  default     = null
}
