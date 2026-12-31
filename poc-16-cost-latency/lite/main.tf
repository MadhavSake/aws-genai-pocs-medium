# POC 16 – Cost and latency: prompt cache, answer cache, model routing, async jobs, batch.
#
#   ask     ─► exact cache ─► semantic cache ─► router ─► Nova Micro / Nova Lite (cached system prompt)
#   submit  ─► job table ─► worker (async Lambda, retries) ─► job table        failure ─► dead Lambda ─► job table
#   batch   ─► S3 ─► Bedrock batch inference ─► S3

variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  type    = string
  default = "genai-poc016-lite"
}

variable "small_model_id" {
  type    = string
  default = "apac.amazon.nova-micro-v1:0"
}

variable "large_model_id" {
  type    = string
  default = "apac.amazon.nova-lite-v1:0"
}

variable "similarity_threshold" {
  description = "Semantic cache: minimum cosine similarity. Starting value, tune with the benchmark."
  type        = number
  default     = 0.6
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  region      = data.aws_region.current.region
  account_id  = data.aws_caller_identity.current.account_id
  models      = [var.small_model_id, var.large_model_id]
  embed_model = "amazon.titan-embed-text-v2:0"
  src         = "${path.module}/.build/src"

  model_arns = concat(
    [for m in local.models : "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${m}"],
    [for m in local.models : "arn:aws:bedrock:*::foundation-model/${replace(m, "/^(us|eu|apac|global)\\./", "")}"],
  )
  env = {
    TABLE       = aws_dynamodb_table.this.name
    SMALL_MODEL = var.small_model_id
    LARGE_MODEL = var.large_model_id
    EMBED_MODEL = local.embed_model
    THRESHOLD   = tostring(var.similarity_threshold)
  }
  table_statement = {
    Effect   = "Allow"
    Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"]
    Resource = aws_dynamodb_table.this.arn
  }
  model_statement = { Effect = "Allow", Action = ["bedrock:InvokeModel"], Resource = concat(local.model_arns, ["arn:aws:bedrock:${local.region}::foundation-model/${local.embed_model}"]) }
}

resource "aws_dynamodb_table" "this" {
  name         = "${var.name_prefix}-cache"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"
  range_key    = "sk"

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }
  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }
}

module "ask" {
  source      = "../../modules/python-lambda"
  name        = "${var.name_prefix}-ask"
  source_dir  = local.src
  handler     = "handlers.ask"
  environment = local.env
  policy_json = jsonencode({ Version = "2012-10-17", Statement = [local.table_statement, local.model_statement] })
}

module "worker" {
  source      = "../../modules/python-lambda"
  name        = "${var.name_prefix}-worker"
  source_dir  = local.src
  handler     = "handlers.worker"
  environment = local.env
  timeout     = 120
  policy_json = jsonencode({
    Version   = "2012-10-17"
    Statement = [local.table_statement, local.model_statement, { Effect = "Allow", Action = ["lambda:InvokeFunction"], Resource = module.dead.arn }]
  })
}

module "dead" {
  source      = "../../modules/python-lambda"
  name        = "${var.name_prefix}-dead"
  source_dir  = local.src
  handler     = "handlers.dead"
  environment = local.env
  policy_json = jsonencode({ Version = "2012-10-17", Statement = [local.table_statement] })
}

module "submit" {
  source      = "../../modules/python-lambda"
  name        = "${var.name_prefix}-submit"
  source_dir  = local.src
  handler     = "handlers.submit"
  environment = merge(local.env, { WORKER = module.worker.name })
  policy_json = jsonencode({
    Version   = "2012-10-17"
    Statement = [local.table_statement, { Effect = "Allow", Action = ["lambda:InvokeFunction"], Resource = module.worker.arn }]
  })
}

# Lambda's own async queue: one retry, then the failure goes to "dead". Production: SQS with a dead-letter queue.
resource "aws_lambda_function_event_invoke_config" "worker" {
  function_name                = module.worker.name
  maximum_retry_attempts       = 1
  maximum_event_age_in_seconds = 3600
  destination_config {
    on_failure {
      destination = module.dead.arn
    }
  }
}

# ---------------------------------------------------------------------------
# Batch inference
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "batch" {
  bucket        = "${var.name_prefix}-batch-${local.account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "batch" {
  bucket                  = aws_s3_bucket.batch.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "batch" {
  bucket = aws_s3_bucket.batch.id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = 7
    }
  }
}

resource "aws_iam_role" "batch" {
  name = "${var.name_prefix}-batch-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "bedrock.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
        ArnLike      = { "aws:SourceArn" = "arn:aws:bedrock:${local.region}:${local.account_id}:model-invocation-job/*" }
      }
    }]
  })
}

resource "aws_iam_role_policy" "batch" {
  name = "batch"
  role = aws_iam_role.batch.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject"], Resource = "${aws_s3_bucket.batch.arn}/*" },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.batch.arn },
      { Effect = "Allow", Action = ["bedrock:InvokeModel"], Resource = local.model_arns },
    ]
  })
}

output "prefix" { value = var.name_prefix }
output "batch_bucket" { value = aws_s3_bucket.batch.id }
output "batch_role_arn" { value = aws_iam_role.batch.arn }
output "small_model_id" { value = var.small_model_id }
