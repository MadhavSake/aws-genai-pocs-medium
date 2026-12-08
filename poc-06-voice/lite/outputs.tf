output "app_url" {
  description = "Open this in a browser (microphone needs HTTPS, which the function URL has)."
  value       = trimsuffix(aws_lambda_function_url.api.function_url, "/")
}

output "voice_bucket" {
  value = aws_s3_bucket.voice.bucket
}

output "hr_table" {
  value = aws_dynamodb_table.hr.name
}

output "access_key_parameter" {
  value = aws_ssm_parameter.access_key.name
}

output "log_groups" {
  value = { for k, g in aws_cloudwatch_log_group.fn : k => g.name }
}
