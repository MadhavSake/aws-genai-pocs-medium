# POC 11 – AgentCore Policy: Cedar rules decide which tool calls an agent may make.
#
#   user JWT ──► Gateway ──► policy engine (5 Cedar policies) ──► tools Lambda
#
# The prompt is not the security boundary: a denied call never reaches the Lambda.

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  type    = string
  default = "genai-poc011-lite"
}

variable "enforcement_mode" {
  type    = string
  default = "ENFORCE"
}

module "gateway" {
  source           = "../../modules/governed-gateway"
  name             = var.name_prefix
  enforcement_mode = var.enforcement_mode
  policies         = { for f in fileset("${path.module}/../policies", "*.cedar") : trimsuffix(f, ".cedar") => file("${path.module}/../policies/${f}") }
}

output "gateway_url" { value = module.gateway.gateway_url }
output "user_pool_id" { value = module.gateway.user_pool_id }
output "client_id" { value = module.gateway.client_id }
output "enforcement_mode" { value = var.enforcement_mode }
