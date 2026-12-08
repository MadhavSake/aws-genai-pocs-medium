output "docs_bucket" {
  description = "Upload test files to s3://<bucket>/incoming/<invoice|pan|id|other>/"
  value       = aws_s3_bucket.docs.bucket
}

output "documents_table" {
  value = aws_dynamodb_table.documents.name
}

output "record_ttl_days" {
  description = "Used by the store step to set expires_at on each record."
  value       = var.record_ttl_days
}

output "app_url" {
  description = "Open this in a browser."
  value       = trimsuffix(aws_lambda_function_url.api.function_url, "/")
}

output "access_key_parameter" {
  value = aws_ssm_parameter.access_key.name
}

output "state_machine_arn" {
  value = aws_sfn_state_machine.pipeline.arn
}

output "log_groups" {
  value = { for k, g in aws_cloudwatch_log_group.fn : k => g.name }
}
