# POC 15 – Advanced RAG: six retrieval strategies, one knowledge base, one exam.
#
#   GitHub Actions: rag/bench.py ─► Bedrock Knowledge Base (S3 Vectors) + Nova ─► hit@1, hit@3, MRR, calls, latency

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  type    = string
  default = "genai-poc015-lite"
}

variable "chunk_max_tokens" {
  description = "Small chunks make retrieval harder and the differences visible."
  type        = number
  default     = 120
}

module "kb" {
  source                   = "../../modules/knowledge-base"
  name                     = var.name_prefix
  description              = "POC 15: fictional company policies, small chunks"
  docs_dir                 = "${path.module}/../../poc-02-rag/docs"
  chunk_max_tokens         = var.chunk_max_tokens
  chunk_overlap_percentage = 10
}

output "knowledge_base_id" { value = module.kb.knowledge_base_id }
output "data_source_id" { value = module.kb.data_source_id }
