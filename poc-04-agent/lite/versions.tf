terraform {
  required_version = ">= 1.10"

  required_providers {
    # S3 Vectors, the KB S3_VECTORS storage type and Bedrock Agents need a recent 6.x.
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.27"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.12"
    }
  }

  # Partial config: values come from backend.hcl (git-ignored).
  #   terraform init -backend-config=backend.hcl
  backend "s3" {}
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project   = "aws-genai-pocs"
      POC       = "poc-04-agent"
      Stack     = "lite"
      ManagedBy = "terraform"
    }
  }
}
