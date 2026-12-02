# Bedrock Knowledge Base backed by Amazon S3 Vectors.
#
#   S3 docs bucket ──(ingestion job)──► chunk ──► Titan embeddings ──► S3 Vectors index
#                                                                         ▲
#   Retrieve / RetrieveAndGenerate ───────────────────────────────────────┘
#
# Pay-per-use only: no OpenSearch Serverless collection (which bills OCUs per
# hour even when idle). Terraform creates the KB; ingestion is started
# separately (start-ingestion-job) because it is an action, not a resource.

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.12"
    }
  }
}

data "aws_region" "current" {}
data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  region     = data.aws_region.current.region
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition

  embedding_model_arn = "arn:${local.partition}:bedrock:${local.region}::foundation-model/${var.embedding_model_id}"

  # Files under docs_dir; *.metadata.json sidecars are uploaded too (Bedrock
  # reads them as per-document attributes used for filtering).
  doc_files = fileset(var.docs_dir, "**/*.{md,txt,html,pdf,csv,docx,json}")

  content_types = {
    md   = "text/markdown"
    txt  = "text/plain"
    html = "text/html"
    pdf  = "application/pdf"
    csv  = "text/csv"
    json = "application/json"
    docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  }
}

# ---------------------------------------------------------------------------
# Source documents
# ---------------------------------------------------------------------------
resource "aws_s3_bucket" "docs" {
  bucket        = "${var.name}-docs-${local.account_id}"
  force_destroy = true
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

resource "aws_s3_object" "docs" {
  for_each = local.doc_files

  bucket       = aws_s3_bucket.docs.id
  key          = "${var.docs_prefix}${each.value}"
  source       = "${var.docs_dir}/${each.value}"
  etag         = filemd5("${var.docs_dir}/${each.value}")
  content_type = lookup(local.content_types, reverse(split(".", each.value))[0], "application/octet-stream")
}

# ---------------------------------------------------------------------------
# Vector store: S3 Vectors bucket + index
# ---------------------------------------------------------------------------
resource "aws_s3vectors_vector_bucket" "this" {
  vector_bucket_name = "${var.name}-vectors"
  force_destroy      = true
}

resource "aws_s3vectors_index" "this" {
  index_name         = "${var.name}-index"
  vector_bucket_name = aws_s3vectors_vector_bucket.this.vector_bucket_name

  data_type       = "float32"
  dimension       = var.embedding_dimensions # must equal the KB embedding dimensions
  distance_metric = "cosine"

  # Bedrock writes every chunk's text and its own bookkeeping into these two
  # keys. Filterable metadata is capped at 2 KB per vector, so a 300-token
  # chunk stored as filterable would fail ingestion. Your own attributes from
  # *.metadata.json stay filterable.
  metadata_configuration {
    non_filterable_metadata_keys = ["AMAZON_BEDROCK_TEXT", "AMAZON_BEDROCK_METADATA"]
  }
}

# ---------------------------------------------------------------------------
# Service role Bedrock assumes during ingestion and retrieval
# ---------------------------------------------------------------------------
data "aws_iam_policy_document" "kb_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock.amazonaws.com"]
    }
    # Confused-deputy protection: only knowledge bases in this account.
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:${local.partition}:bedrock:${local.region}:${local.account_id}:knowledge-base/*"]
    }
  }
}

resource "aws_iam_role" "kb" {
  name               = "${var.name}-kb-role"
  assume_role_policy = data.aws_iam_policy_document.kb_assume.json
}

data "aws_iam_policy_document" "kb" {
  statement {
    sid       = "EmbeddingModel"
    actions   = ["bedrock:InvokeModel"]
    resources = [local.embedding_model_arn]
  }

  statement {
    sid       = "ListDocs"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.docs.arn]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceAccount"
      values   = [local.account_id]
    }
  }

  statement {
    sid       = "ReadDocs"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.docs.arn}/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceAccount"
      values   = [local.account_id]
    }
  }

  statement {
    sid = "VectorIndex"
    actions = [
      "s3vectors:GetIndex",
      "s3vectors:PutVectors",
      "s3vectors:GetVectors",
      "s3vectors:DeleteVectors",
      "s3vectors:QueryVectors",
    ]
    resources = [aws_s3vectors_index.this.index_arn]
  }
}

resource "aws_iam_role_policy" "kb" {
  name   = "${var.name}-kb-policy"
  role   = aws_iam_role.kb.id
  policy = data.aws_iam_policy_document.kb.json
}

# New IAM roles take a few seconds to propagate; without the wait, creating the
# knowledge base can fail with "could not assume role".
resource "time_sleep" "kb_role" {
  create_duration = "15s"
  depends_on      = [aws_iam_role_policy.kb]
}

# ---------------------------------------------------------------------------
# Knowledge base + S3 data source
# ---------------------------------------------------------------------------
resource "aws_bedrockagent_knowledge_base" "this" {
  name        = "${var.name}-kb"
  description = var.description
  role_arn    = aws_iam_role.kb.arn

  knowledge_base_configuration {
    type = "VECTOR"
    vector_knowledge_base_configuration {
      embedding_model_arn = local.embedding_model_arn
      embedding_model_configuration {
        bedrock_embedding_model_configuration {
          dimensions          = var.embedding_dimensions
          embedding_data_type = "FLOAT32"
        }
      }
    }
  }

  storage_configuration {
    type = "S3_VECTORS"
    s3_vectors_configuration {
      index_arn = aws_s3vectors_index.this.index_arn
    }
  }

  # The role must be usable before Bedrock validates access to the index.
  depends_on = [time_sleep.kb_role]
}

resource "aws_bedrockagent_data_source" "docs" {
  knowledge_base_id = aws_bedrockagent_knowledge_base.this.id
  name              = "${var.name}-s3-docs"

  # RETAIN: on destroy Bedrock does not try to delete vectors one by one; the
  # whole vector bucket is removed anyway (force_destroy). DELETE can leave the
  # data source stuck in DELETE_UNSUCCESSFUL if the index is already gone.
  data_deletion_policy = "RETAIN"

  data_source_configuration {
    type = "S3"
    s3_configuration {
      bucket_arn         = aws_s3_bucket.docs.arn
      inclusion_prefixes = var.docs_prefix == "" ? null : [var.docs_prefix]
    }
  }

  vector_ingestion_configuration {
    chunking_configuration {
      chunking_strategy = "FIXED_SIZE"
      fixed_size_chunking_configuration {
        max_tokens         = var.chunk_max_tokens
        overlap_percentage = var.chunk_overlap_percentage
      }
    }
  }
}
