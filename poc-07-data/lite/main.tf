# POC 07 – Data pipeline + Text-to-SQL lite stack (DuckDB in Lambda)
#
#   data/raw/*.csv ──terraform──► S3 raw/<table>/<table>.csv
#                                   │ etl Lambda (DuckDB): load, 11 quality checks, transform
#                                   ▼
#                       S3 curated/sales/invoice_month=YYYY-MM/*.parquet (12 partitions)
#                          curated/customers/, curated/products/, curated/_manifest.json
#                                   ▲ read-only (copied to /tmp, opened READ_ONLY)
#   browser ──► api Lambda: Bedrock Nova → SQL → guard → DuckDB (no file/network access)
#
# No Glue or Athena: the deploy role needs only S3, Lambda, IAM, logs and SSM.
# POC 07 B (poc-07b-athena) is the same idea on Glue + Athena.
# This file holds storage; pipeline.tf holds the Lambdas, IAM and the function URL.

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  account_id  = data.aws_caller_identity.current.account_id
  region      = data.aws_region.current.region
  bucket_name = "${var.name_prefix}-data-${local.account_id}"
  raw_files   = fileset("${path.module}/../data/raw", "*/*.csv")
}

# ---------------------------------------------------------------------------
# Data bucket
#   raw/<table>/<table>.csv   fictional source data (uploaded by Terraform)
#   curated/                  Parquet + _manifest.json written by the etl Lambda
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "data" {
  bucket        = local.bucket_name
  force_destroy = true # POC: destroy must succeed with curated files present
}

resource "aws_s3_bucket_public_access_block" "data" {
  bucket                  = aws_s3_bucket.data.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "data" {
  bucket = aws_s3_bucket.data.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "data" {
  bucket = aws_s3_bucket.data.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "data" {
  bucket = aws_s3_bucket.data.id

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

data "aws_iam_policy_document" "data_bucket" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.data.arn,
      "${aws_s3_bucket.data.arn}/*",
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

resource "aws_s3_bucket_policy" "data" {
  bucket     = aws_s3_bucket.data.id
  policy     = data.aws_iam_policy_document.data_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.data]
}

resource "aws_s3_object" "raw" {
  for_each     = local.raw_files
  bucket       = aws_s3_bucket.data.id
  key          = "raw/${each.value}"
  source       = "${path.module}/../../poc-07-data/data/raw/${each.value}"
  etag         = filemd5("${path.module}/../../poc-07-data/data/raw/${each.value}")
  content_type = "text/csv"
}

# Shared key for the UI (not real auth; stops casual scanners spending Bedrock calls).
resource "random_password" "access_key" {
  length  = 24
  special = false
}

resource "aws_ssm_parameter" "access_key" {
  name        = "/${var.name_prefix}/access-key"
  description = "Shared key for the POC 07 Text-to-SQL UI"
  type        = "SecureString"
  value       = random_password.access_key.result
}
