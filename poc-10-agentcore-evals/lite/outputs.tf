output "agent_runtime_arn" {
  value = aws_bedrockagentcore_agent_runtime.team.agent_runtime_arn
}

output "agent_runtime_id" {
  value = aws_bedrockagentcore_agent_runtime.team.agent_runtime_id
}

output "knowledge_base_id" {
  value = module.kb.knowledge_base_id
}

output "data_source_id" {
  value = module.kb.data_source_id
}

output "inference_profiles" {
  description = "One application inference profile per agent."
  value       = { for k, p in aws_bedrock_inference_profile.agent : k => p.arn }
}

output "agent_model_id" {
  value = var.agent_model_id
}
