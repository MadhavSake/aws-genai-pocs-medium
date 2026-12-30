output "gateway_url" { value = aws_bedrockagentcore_gateway.this.gateway_url }
output "gateway_arn" { value = aws_bedrockagentcore_gateway.this.gateway_arn }
output "user_pool_id" { value = aws_cognito_user_pool.this.id }
output "client_id" { value = aws_cognito_user_pool_client.this.id }
output "discovery_url" { value = "https://cognito-idp.${local.region}.amazonaws.com/${aws_cognito_user_pool.this.id}/.well-known/openid-configuration" }
output "tools_log_group" { value = aws_cloudwatch_log_group.tools.name }
