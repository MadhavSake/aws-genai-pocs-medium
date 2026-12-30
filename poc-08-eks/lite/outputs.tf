output "cluster_name" {
  value = aws_eks_cluster.this.name
}

output "kubernetes_version" {
  value = aws_eks_cluster.this.version
}

output "vpc_id" {
  value = aws_vpc.this.id
}

output "ecr_repository_url" {
  value = aws_ecr_repository.app.repository_url
}

output "history_table" {
  value = aws_dynamodb_table.history.name
}

output "history_ttl_days" {
  value = var.history_ttl_days
}

output "enable_bedrock" {
  value = var.enable_bedrock
}

output "app_namespace" {
  value = var.app_namespace
}

output "app_service_account" {
  value = var.app_service_account
}

output "access_key_parameter" {
  description = "aws ssm get-parameter --name <this> --with-decryption"
  value       = aws_ssm_parameter.access_key.name
}

output "kubeconfig_command" {
  value = "aws eks update-kubeconfig --region ${var.region} --name ${aws_eks_cluster.this.name}"
}
