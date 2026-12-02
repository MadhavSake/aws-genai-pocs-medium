terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  # Partial config: bucket/key/region come from -backend-config in CI.
  backend "s3" {}
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project   = "aws-genai-pocs"
      POC       = "poc-03-guardrails"
      Stack     = "lite"
      ManagedBy = "terraform"
    }
  }
}
