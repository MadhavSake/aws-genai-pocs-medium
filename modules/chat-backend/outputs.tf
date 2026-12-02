output "function_name" {
  value = aws_lambda_function.this.function_name
}

output "function_arn" {
  value = aws_lambda_function.this.arn
}

output "response_streaming_invoke_arn" {
  description = "Use with API Gateway REST integrations in STREAM mode."
  value       = aws_lambda_function.this.response_streaming_invoke_arn
}

output "role_name" {
  value = aws_iam_role.this.name
}

output "function_url" {
  value = var.create_function_url ? aws_lambda_function_url.this[0].function_url : null
}

output "function_url_domain" {
  description = "Hostname of the function URL, for use as a CloudFront origin."
  value       = var.create_function_url ? trimsuffix(trimprefix(aws_lambda_function_url.this[0].function_url, "https://"), "/") : null
}

output "log_group_name" {
  value = aws_cloudwatch_log_group.this.name
}
