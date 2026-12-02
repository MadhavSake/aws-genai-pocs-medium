output "ask_url" {
  description = "Open this in a browser."
  value       = trimsuffix(aws_lambda_function_url.ask.function_url, "/")
}

output "access_key" {
  description = "Enter this in the UI. Read with: terraform output -raw access_key"
  value       = random_password.access_key.result
  sensitive   = true
}

output "access_key_parameter" {
  value = aws_ssm_parameter.access_key.name
}

output "knowledge_base_id" {
  value = module.kb.knowledge_base_id
}

output "data_source_id" {
  value = module.kb.data_source_id
}

output "docs_bucket" {
  value = module.kb.docs_bucket
}

output "vector_bucket_name" {
  value = module.kb.vector_bucket_name
}

output "vector_index_arn" {
  value = module.kb.vector_index_arn
}

output "function_name" {
  value = aws_lambda_function.ask.function_name
}

output "log_group" {
  value = aws_cloudwatch_log_group.ask.name
}

output "model_id" {
  value = var.model_id
}

output "embedding_model_id" {
  value = var.embedding_model_id
}
