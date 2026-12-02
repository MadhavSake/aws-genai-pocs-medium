variable "name" {
  description = "Prefix for every resource (must start with genai-poc0 for the deploy role). Lowercase letters, digits and hyphens."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{2,40}$", var.name))
    error_message = "name must be 3-41 lowercase letters, digits or hyphens (S3 and S3 Vectors naming rules)."
  }
}

variable "description" {
  type    = string
  default = "RAG knowledge base (S3 Vectors)"
}

variable "docs_dir" {
  description = "Local folder whose files are uploaded to the docs bucket."
  type        = string
}

variable "docs_prefix" {
  description = "Key prefix for uploaded documents; also the data source inclusion prefix."
  type        = string
  default     = "docs/"
}

variable "embedding_model_id" {
  description = "Bedrock embedding model (foundation model ID, not an inference profile)."
  type        = string
  default     = "amazon.titan-embed-text-v2:0"
}

variable "embedding_dimensions" {
  description = "Embedding size. Titan Text Embeddings V2 supports 256, 512 or 1024."
  type        = number
  default     = 1024

  validation {
    condition     = contains([256, 512, 1024], var.embedding_dimensions)
    error_message = "embedding_dimensions must be 256, 512 or 1024 for Titan Text Embeddings V2."
  }
}

variable "chunk_max_tokens" {
  description = "Fixed-size chunking: max tokens per chunk."
  type        = number
  default     = 300
}

variable "chunk_overlap_percentage" {
  description = "Fixed-size chunking: overlap between adjacent chunks (1-99)."
  type        = number
  default     = 20
}
