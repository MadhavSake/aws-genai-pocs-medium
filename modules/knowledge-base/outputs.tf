output "knowledge_base_id" {
  value = aws_bedrockagent_knowledge_base.this.id
}

output "knowledge_base_arn" {
  value = aws_bedrockagent_knowledge_base.this.arn
}

output "data_source_id" {
  value = aws_bedrockagent_data_source.docs.data_source_id
}

output "docs_bucket" {
  value = aws_s3_bucket.docs.id
}

output "docs_prefix" {
  value = var.docs_prefix
}

output "vector_bucket_name" {
  value = aws_s3vectors_vector_bucket.this.vector_bucket_name
}

output "vector_index_arn" {
  value = aws_s3vectors_index.this.index_arn
}

output "embedding_model_arn" {
  value = local.embedding_model_arn
}

output "document_count" {
  description = "Files uploaded, including *.metadata.json sidecars."
  value       = length(local.doc_files)
}
