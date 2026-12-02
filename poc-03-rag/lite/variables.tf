variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack."
  type        = string
  default     = "genai-poc03-lite"
}

variable "model_id" {
  description = "Generation model: inference profile ID used by Converse and RetrieveAndGenerate. Verify with: aws bedrock list-inference-profiles --region ap-south-1"
  type        = string
  default     = "apac.amazon.nova-micro-v1:0"
}

variable "foundation_model_id" {
  description = "Foundation model behind model_id (used for IAM)."
  type        = string
  default     = "amazon.nova-micro-v1:0"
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
  description = "Chunks retrieved per question."
  type        = number
  default     = 5
}

variable "max_tokens" {
  description = "Max output tokens per answer."
  type        = number
  default     = 512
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
