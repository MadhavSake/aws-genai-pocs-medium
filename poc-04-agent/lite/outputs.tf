output "chat_url" {
  description = "Open this in a browser."
  value       = trimsuffix(aws_lambda_function_url.chat.function_url, "/")
}

output "access_key" {
  description = "Enter this in the UI. Read with: terraform output -raw access_key"
  value       = random_password.access_key.result
  sensitive   = true
}

output "access_key_parameter" {
  value = aws_ssm_parameter.access_key.name
}

output "agent_runtime_arn" {
  value = aws_bedrockagentcore_agent_runtime.hr.agent_runtime_arn
}

output "agent_runtime_id" {
  value = aws_bedrockagentcore_agent_runtime.hr.agent_runtime_id
}

output "gateway_url" {
  value = aws_bedrockagentcore_gateway.hr.gateway_url
}

output "memory_id" {
  value = var.enable_memory ? aws_bedrockagentcore_memory.hr[0].id : "disabled"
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

output "hr_table" {
  value = aws_dynamodb_table.hr.name
}

output "chat_function_name" {
  value = aws_lambda_function.chat.function_name
}

output "tools_function_name" {
  value = aws_lambda_function.tools.function_name
}

output "chat_log_group" {
  value = aws_cloudwatch_log_group.chat.name
}

output "tools_log_group" {
  value = aws_cloudwatch_log_group.tools.name
}

output "agent_model_id" {
  value = var.agent_model_id
}

output "embedding_model_id" {
  value = var.embedding_model_id
}
