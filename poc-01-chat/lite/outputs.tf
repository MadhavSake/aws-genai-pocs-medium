output "chat_url" {
  description = "Open this in a browser."
  value       = var.enable_cloudfront ? "https://${module.frontend[0].domain_name}" : trimsuffix(module.backend.function_url, "/")
}

output "access_key" {
  description = "Enter this in the UI. Read with: terraform output -raw access_key"
  value       = random_password.access_key.result
  sensitive   = true
}

output "access_key_parameter" {
  description = "SSM parameter holding the access key."
  value       = aws_ssm_parameter.access_key.name
}

output "function_name" {
  value = module.backend.function_name
}

output "log_group" {
  value = module.backend.log_group_name
}

output "table_name" {
  value = module.session_store.table_name
}

output "model_id" {
  value = var.model_id
}
