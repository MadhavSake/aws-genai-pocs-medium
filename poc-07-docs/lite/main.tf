# POC 07 – Document processing lite stack
#
#   PUT incoming/<doc-type>/<file> ──► S3 docs bucket
#                                         │ s3:ObjectCreated (bucket notification)
#                                         ▼
#                               Lambda start ──► Step Functions pipeline
#                                 extract (Textract) → validate (rules) → mask (Comprehend)
#                                         ▼
#                               DynamoDB documents table ◄── UI/API function URL
#
# This file holds the storage layer; pipeline.tf holds the Lambdas, IAM,
# state machine, bucket notification and the UI/API function URL.

data "aws_caller_identity" "current" {}

locals {
  account_id  = data.aws_caller_identity.current.account_id
  bucket_name = "${var.name_prefix}-docs-${local.account_id}"
  table_name  = "${var.name_prefix}-documents"
}

# ---------------------------------------------------------------------------
# Documents bucket
#   incoming/<doc-type>/   raw uploads (unmasked PII, short expiry)
#   results/<doc-id>/      raw Textract JSON for debugging (short expiry)
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "docs" {
  bucket        = local.bucket_name
  force_destroy = true # POC: destroy must succeed with test files present
}

resource "aws_s3_bucket_public_access_block" "docs" {
  bucket                  = aws_s3_bucket.docs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "docs" {
  bucket = aws_s3_bucket.docs.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "docs" {
  bucket = aws_s3_bucket.docs.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "docs" {
  bucket = aws_s3_bucket.docs.id

  rule {
    id     = "expire-incoming"
    status = "Enabled"
    filter {
      prefix = "incoming/"
    }
    expiration {
      days = var.incoming_expiry_days
    }
  }

  rule {
    id     = "expire-results"
    status = "Enabled"
    filter {
      prefix = "results/"
    }
    expiration {
      days = var.results_expiry_days
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# Deny plain-HTTP access.
data "aws_iam_policy_document" "docs_bucket" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    resources = [
      aws_s3_bucket.docs.arn,
      "${aws_s3_bucket.docs.arn}/*",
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

resource "aws_s3_bucket_policy" "docs" {
  bucket     = aws_s3_bucket.docs.id
  policy     = data.aws_iam_policy_document.docs_bucket.json
  depends_on = [aws_s3_bucket_public_access_block.docs]
}

# ---------------------------------------------------------------------------
# Documents table: one item per processed document, masked values only
#   pk: doc_id     gsi by_status: status + created_at (UI list, review queue)
# ---------------------------------------------------------------------------
resource "aws_dynamodb_table" "documents" {
  name         = local.table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "doc_id"

  attribute {
    name = "doc_id"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  attribute {
    name = "created_at"
    type = "S"
  }

  global_secondary_index {
    name            = "by_status"
    hash_key        = "status"
    range_key       = "created_at"
    projection_type = "ALL"
  }

  ttl {
    attribute_name = "expires_at"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }
}
