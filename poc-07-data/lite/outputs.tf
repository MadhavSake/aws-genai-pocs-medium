output "app_url" {
  description = "Open this in a browser and paste the access key."
  value       = trimsuffix(aws_lambda_function_url.api.function_url, "/")
}

output "data_bucket" {
  value = aws_s3_bucket.data.bucket
}

output "etl_function" {
  value = aws_lambda_function.fn["etl"].function_name
}

output "access_key_parameter" {
  value = aws_ssm_parameter.access_key.name
}
