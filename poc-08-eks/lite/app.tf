locals {
  pod_identity_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pods.eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
    }]
  })
}

# ---------------------------------------------------------------------------
# Container image registry
# ---------------------------------------------------------------------------
resource "aws_ecr_repository" "app" {
  name                 = "${var.name_prefix}-app"
  image_tag_mutability = "MUTABLE"
  force_delete         = true # destroy removes the images too

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 5 images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 5
      }
      action = { type = "expire" }
    }]
  })
}

# ---------------------------------------------------------------------------
# Question/answer history: DynamoDB (pods reach it through EKS Pod Identity, no keys)
# ---------------------------------------------------------------------------
resource "aws_dynamodb_table" "history" {
  name         = "${var.name_prefix}-history"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"

  attribute {
    name = "id"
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

resource "aws_iam_role" "app" {
  name               = "${var.name_prefix}-app"
  assume_role_policy = local.pod_identity_trust
}

resource "aws_iam_role_policy" "app" {
  name = "history-table"
  role = aws_iam_role.app.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["dynamodb:PutItem", "dynamodb:Scan", "dynamodb:DescribeTable"]
      Resource = aws_dynamodb_table.history.arn
    }]
  })
}

# Only with enable_bedrock = true (LLM_PROVIDER=bedrock in the app).
resource "aws_iam_role_policy" "app_bedrock" {
  count = var.enable_bedrock ? 1 : 0

  name = "bedrock-invoke"
  role = aws_iam_role.app.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
      Resource = [
        "arn:aws:bedrock:*::foundation-model/*",
        "arn:aws:bedrock:*:*:inference-profile/*",
      ]
    }]
  })
}

resource "aws_eks_pod_identity_association" "app" {
  cluster_name    = aws_eks_cluster.this.name
  namespace       = var.app_namespace
  service_account = var.app_service_account
  role_arn        = aws_iam_role.app.arn
}

# ---------------------------------------------------------------------------
# AWS Load Balancer Controller (installed by the workflow with Helm)
# Policy pinned to the controller version: policies/aws-load-balancer-controller-v3.6.2.json
# ---------------------------------------------------------------------------
resource "aws_iam_role" "lbc" {
  name               = "${var.name_prefix}-lbc"
  assume_role_policy = local.pod_identity_trust
}

resource "aws_iam_role_policy" "lbc" {
  name   = "aws-load-balancer-controller"
  role   = aws_iam_role.lbc.id
  policy = file("${path.module}/policies/aws-load-balancer-controller-v3.6.2.json")
}

resource "aws_eks_pod_identity_association" "lbc" {
  cluster_name    = aws_eks_cluster.this.name
  namespace       = "kube-system"
  service_account = "aws-load-balancer-controller"
  role_arn        = aws_iam_role.lbc.arn
}

# ---------------------------------------------------------------------------
# Shared key for /api/ask and the CPU burn endpoint (keeps the public URL from being used freely)
# ---------------------------------------------------------------------------
resource "random_password" "access_key" {
  length  = 32
  special = false
}

resource "aws_ssm_parameter" "access_key" {
  name  = "/${var.name_prefix}/access-key"
  type  = "SecureString"
  value = random_password.access_key.result
}
