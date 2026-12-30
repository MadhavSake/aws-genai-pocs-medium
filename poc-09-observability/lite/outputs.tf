output "ask_url" {
  description = "Open this in a browser."
  value       = trimsuffix(aws_lambda_function_url.ask.function_url, "/")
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

output "ask_function" {
  value = aws_lambda_function.ask.function_name
}

output "eval_function" {
  value = aws_lambda_function.eval.function_name
}

output "ask_log_group" {
  value = aws_cloudwatch_log_group.ask.name
}

output "invocation_log_group" {
  value = aws_cloudwatch_log_group.invocations.name
}

output "dashboard_url" {
  value = "https://${local.region}.console.aws.amazon.com/cloudwatch/home?region=${local.region}#dashboards/dashboard/${aws_cloudwatch_dashboard.this.dashboard_name}"
}

output "rag_profile_arn" {
  value = aws_bedrock_inference_profile.rag.arn
}

output "judge_profile_arn" {
  value = aws_bedrock_inference_profile.judge.arn
}

output "model_id" {
  value = var.model_id
}

output "judge_model_id" {
  value = var.judge_model_id
}
