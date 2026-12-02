# POC 01 – lite stack
#
#   enable_cloudfront = true:
#     Browser ──► CloudFront ──► S3 (static UI)            via OAC
#                            └─► /api/* Lambda function URL via OAC (IAM auth, streaming)
#   enable_cloudfront = false (default; works on unverified new accounts):
#     Browser ──► Lambda function URL (public, key-protected) serves UI and /api/*
#                                   ├─► Bedrock Converse API (inference profile)
#                                   └─► DynamoDB (chat history, TTL)

# Shared key the UI must send in the x-poc-key header. Not real auth: it stops
# casual scanners from spending your Bedrock tokens. prod-ready uses Cognito.
resource "random_password" "access_key" {
  length  = 24
  special = false
}

# Stored in SSM so you can read it without Terraform (e.g. after a CI deploy):
#   aws ssm get-parameter --name /genai-poc01-lite/access-key --with-decryption \
#     --query Parameter.Value --output text
resource "aws_ssm_parameter" "access_key" {
  name        = "/${var.name_prefix}/access-key"
  description = "Shared key for the POC 01 lite chat UI"
  type        = "SecureString"
  value       = random_password.access_key.result
}

module "session_store" {
  source = "../../modules/session-store"
  name   = "${var.name_prefix}-sessions"
}

module "backend" {
  source = "../../modules/chat-backend"

  name                 = "${var.name_prefix}-chat"
  source_dir           = "${path.module}/../app/lambda"
  web_index_file       = var.enable_cloudfront ? null : "${path.module}/../app/web/index.html"
  url_auth_type        = var.enable_cloudfront ? "AWS_IAM" : "NONE"
  model_id             = var.model_id
  foundation_model_id  = var.foundation_model_id
  table_name           = module.session_store.table_name
  table_arn            = module.session_store.table_arn
  access_key           = random_password.access_key.result
  system_prompt        = var.system_prompt
  max_tokens           = var.max_tokens
  max_turns            = var.max_turns
  history_ttl_days     = var.history_ttl_days
  log_retention_days   = var.log_retention_days
  reserved_concurrency = var.reserved_concurrency
}

# ---------------------------------------------------------------------------
# Optional CloudFront front door (S3 UI + OAC to the function URL).
# New AWS accounts cannot create CloudFront distributions until AWS verifies
# them; until then the function URL serves the UI itself.
# ---------------------------------------------------------------------------
module "frontend" {
  source = "../../modules/chat-frontend"
  count  = var.enable_cloudfront ? 1 : 0

  name              = var.name_prefix
  web_dir           = "${path.module}/../app/web"
  api_origin_domain = module.backend.function_url_domain
}

# Only this distribution may call the function URL.
resource "aws_lambda_permission" "cloudfront_url" {
  count                  = var.enable_cloudfront ? 1 : 0
  statement_id           = "AllowCloudFrontInvokeFunctionUrl"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = module.backend.function_name
  principal              = "cloudfront.amazonaws.com"
  source_arn             = module.frontend[0].distribution_arn
  function_url_auth_type = "AWS_IAM"
}

resource "aws_lambda_permission" "cloudfront_invoke" {
  count                    = var.enable_cloudfront ? 1 : 0
  statement_id             = "AllowCloudFrontInvokeFunction"
  action                   = "lambda:InvokeFunction"
  function_name            = module.backend.function_name
  principal                = "cloudfront.amazonaws.com"
  source_arn               = module.frontend[0].distribution_arn
  invoked_via_function_url = true
}
