# POC 06 – Voice assistant lite stack
#
#   browser (mic) ──POST /api/upload──► api Lambda ──► S3 incoming/<emp>/<id>.webm
#                                                         │ s3:ObjectCreated
#                                                         ▼
#                                     process Lambda ──► Amazon Transcribe (batch, hi-IN / en-IN)
#                                                         │ writes transcripts/<id>.json
#                                                         ▼ s3:ObjectCreated
#                                     respond Lambda: Bedrock Nova (intent + dates)
#                                                     + hr.mjs rules (balance / check leave)
#                                                     + Amazon Polly (Kajal) ──► results/<id>.mp3
#                                                         ▼
#   browser polls GET /api/requests/<id> ◄── DynamoDB (status, transcript, reply)
#
# This file holds storage and seed data; pipeline.tf holds the Lambdas, IAM,
# bucket notifications and the function URL.

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  account_id  = data.aws_caller_identity.current.account_id
  region      = data.aws_region.current.region
  bucket_name = "${var.name_prefix}-voice-${local.account_id}"
}

# ---------------------------------------------------------------------------
# Audio bucket
#   incoming/<employee>/<id>.<ext>   recordings (deleted after transcription)
#   transcripts/<id>.json            Transcribe output (deleted after use)
#   results/<id>.mp3                 Polly reply
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "voice" {
  bucket        = local.bucket_name
  force_destroy = true # POC: destroy must succeed with test files present
}

resource "aws_s3_bucket_public_access_block" "voice" {
  bucket                  = aws_s3_bucket.voice.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "voice" {
  bucket = aws_s3_bucket.voice.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "voice" {
  bucket = aws_s3_bucket.voice.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "voice" {
  bucket = aws_s3_bucket.voice.id

  rule {
    id     = "expire-everything"
    status = "Enabled"
    filter {}
    expiration {
      days = var.audio_expiry_days
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

data "aws_iam_policy_document" "voice_bucket" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.voice.arn,
      "${aws_s3_bucket.voice.arn}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "voice" {
  bucket     = aws_s3_bucket.voice.id
  policy     = data.aws_iam_policy_document.voice_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.voice]
}

# ---------------------------------------------------------------------------
# One table (same layout as POC 04, plus voice request records)
#   EMP#<id>    PROFILE | REQ#<start>#<request id>
#   VOICE#<id>  STATUS   (TTL)
# ---------------------------------------------------------------------------
resource "aws_dynamodb_table" "hr" {
  name         = "${var.name_prefix}-hr"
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

  server_side_encryption {
    enabled = true
  }
}

# Terraform owns the profiles, so every apply resets balances to the seed values.
resource "aws_dynamodb_table_item" "employee" {
  for_each = var.demo_employees

  table_name = aws_dynamodb_table.hr.name
  hash_key   = aws_dynamodb_table.hr.hash_key
  range_key  = aws_dynamodb_table.hr.range_key

  item = jsonencode({
    pk             = { S = "EMP#${each.key}" }
    sk             = { S = "PROFILE" }
    name           = { S = each.value.name }
    manager        = { S = each.value.manager }
    annual_balance = { N = tostring(each.value.annual_balance) }
    sick_balance   = { N = tostring(each.value.sick_balance) }
  })
}

# Shared key for the UI (not real auth; stops casual scanners spending Transcribe/Polly/Bedrock calls).
resource "random_password" "access_key" {
  length  = 24
  special = false
}

resource "aws_ssm_parameter" "access_key" {
  name        = "/${var.name_prefix}/access-key"
  description = "Shared key for the POC 06 voice assistant UI"
  type        = "SecureString"
  value       = random_password.access_key.result
}
