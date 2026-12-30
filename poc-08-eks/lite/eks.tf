data "aws_eks_cluster_versions" "standard" {
  version_status = "STANDARD_SUPPORT"
}

locals {
  # Newest version still in standard support ($0.10/h). Versions are "1.NN", so a
  # string sort is enough.
  kubernetes_version = coalesce(
    var.kubernetes_version,
    reverse(sort([for v in data.aws_eks_cluster_versions.standard.cluster_versions : v.cluster_version]))[0]
  )
}

# ---------------------------------------------------------------------------
# Cluster (control plane)
# ---------------------------------------------------------------------------
resource "aws_iam_role" "cluster" {
  name = "${var.name_prefix}-cluster"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "eks.amazonaws.com" }
      Action    = ["sts:AssumeRole", "sts:TagSession"]
    }]
  })
}

resource "aws_iam_role_policy_attachment" "cluster" {
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKSClusterPolicy"
}

resource "aws_eks_cluster" "this" {
  name     = var.name_prefix
  version  = local.kubernetes_version
  role_arn = aws_iam_role.cluster.arn

  # Add-ons are created below as EKS managed add-ons, not as unmanaged defaults.
  bootstrap_self_managed_addons = false

  access_config {
    # Access entries only (no aws-auth ConfigMap). The identity that creates the
    # cluster (the GitHub deploy role) becomes cluster-admin.
    authentication_mode                         = "API"
    bootstrap_cluster_creator_admin_permissions = true
  }

  # STANDARD: at the end of standard support EKS upgrades the cluster instead of
  # moving it to extended support ($0.60/h instead of $0.10/h).
  upgrade_policy {
    support_type = "STANDARD"
  }

  vpc_config {
    subnet_ids = aws_subnet.public[*].id
    # GitHub-hosted runners call the API server, so the endpoint stays public.
    endpoint_public_access  = true
    endpoint_private_access = true
  }

  # Control plane logs cost money; turn on "api", "audit" when needed.
  enabled_cluster_log_types = []

  depends_on = [aws_iam_role_policy_attachment.cluster]
}

resource "aws_eks_access_entry" "admins" {
  for_each = toset(var.admin_principal_arns)

  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
}

resource "aws_eks_access_policy_association" "admins" {
  for_each = toset(var.admin_principal_arns)

  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"

  access_scope {
    type = "cluster"
  }

  depends_on = [aws_eks_access_entry.admins]
}

resource "aws_eks_access_entry" "viewers" {
  for_each = toset(var.viewer_principal_arns)

  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
}

resource "aws_eks_access_policy_association" "viewers" {
  for_each = toset(var.viewer_principal_arns)

  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
  policy_arn    = "arn:aws:eks::aws:cluster-access-policy/AmazonEKSViewPolicy"

  access_scope {
    type = "cluster"
  }

  depends_on = [aws_eks_access_entry.viewers]
}

# ---------------------------------------------------------------------------
# Add-ons needed before nodes join (CNI, kube-proxy, Pod Identity agent)
# ---------------------------------------------------------------------------
locals {
  pre_compute_addons = {
    # The VPC CNI enforces Kubernetes NetworkPolicy (node agent) when this is on.
    "vpc-cni"                = jsonencode({ enableNetworkPolicy = "true" })
    "kube-proxy"             = null
    "eks-pod-identity-agent" = null
  }
}

resource "aws_eks_addon" "pre_compute" {
  for_each = local.pre_compute_addons

  cluster_name                = aws_eks_cluster.this.name
  addon_name                  = each.key
  configuration_values        = each.value
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"
}

# ---------------------------------------------------------------------------
# Managed node groups: Graviton Spot
#   spot: system add-ons, controllers and the chat app (small, burstable)
#   llm:  Ollama model server only (tainted), 8 GiB memory
# ---------------------------------------------------------------------------
resource "aws_iam_role" "node" {
  name = "${var.name_prefix}-node"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "node" {
  for_each = toset([
    "arn:aws:iam::aws:policy/AmazonEKSWorkerNodePolicy",
    "arn:aws:iam::aws:policy/AmazonEKS_CNI_Policy",
    "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly",
  ])

  role       = aws_iam_role.node.name
  policy_arn = each.value
}

resource "aws_eks_node_group" "spot" {
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "${var.name_prefix}-nodes"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = aws_subnet.public[*].id

  ami_type       = "AL2023_ARM_64_STANDARD"
  capacity_type  = var.capacity_type
  instance_types = var.node_instance_types
  disk_size      = var.node_disk_gb

  scaling_config {
    desired_size = var.node_desired
    min_size     = var.node_min
    max_size     = var.node_max
  }

  update_config {
    max_unavailable = 1
  }

  labels = {
    "poc10/pool" = "spot-arm64"
  }

  # The scale test may change the desired size; Terraform should not undo it.
  lifecycle {
    ignore_changes = [scaling_config[0].desired_size]
  }

  depends_on = [
    aws_iam_role_policy_attachment.node,
    aws_eks_addon.pre_compute,
  ]
}

resource "aws_eks_node_group" "llm" {
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "${var.name_prefix}-llm"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = aws_subnet.public[*].id

  ami_type       = "AL2023_ARM_64_STANDARD"
  capacity_type  = var.capacity_type
  instance_types = var.llm_instance_types
  disk_size      = var.llm_disk_gb

  scaling_config {
    desired_size = 1
    min_size     = 1
    max_size     = 1
  }

  update_config {
    max_unavailable = 1
  }

  labels = {
    "poc10/pool" = "llm"
  }

  # Only pods that tolerate this (the model server) run here.
  taint {
    key    = "poc10/llm"
    value  = "true"
    effect = "NO_SCHEDULE"
  }

  depends_on = [
    aws_iam_role_policy_attachment.node,
    aws_eks_addon.pre_compute,
  ]
}

# CoreDNS needs running nodes before it becomes ACTIVE.
resource "aws_eks_addon" "coredns" {
  cluster_name                = aws_eks_cluster.this.name
  addon_name                  = "coredns"
  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"

  depends_on = [aws_eks_node_group.spot]
}
