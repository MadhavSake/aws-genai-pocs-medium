variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  description = "Prefix for every resource in this stack. Must match the deploy role's genai-poc1* pattern (ManagedNamePattern2)."
  type        = string
  default     = "genai-poc10-lite"
}

variable "kubernetes_version" {
  description = "EKS version. null = the newest version in standard support (extended support costs 6x)."
  type        = string
  default     = null
}

variable "vpc_cidr" {
  type    = string
  default = "10.10.0.0/16"
}

variable "capacity_type" {
  description = "SPOT (cheapest) or ON_DEMAND (if Spot capacity is not available). Changing it replaces the node group."
  type        = string
  default     = "SPOT"

  validation {
    condition     = contains(["SPOT", "ON_DEMAND"], var.capacity_type)
    error_message = "capacity_type must be SPOT or ON_DEMAND."
  }
}

variable "node_instance_types" {
  description = "System/app pool: Graviton (arm64) burstable types. More than one type gives Spot more pools to choose from."
  type        = list(string)
  default     = ["t4g.small", "t4g.medium"]
}

variable "node_desired" {
  type    = number
  default = 2
}

variable "node_min" {
  type    = number
  default = 1
}

variable "node_max" {
  description = "Upper limit of the system/app pool."
  type        = number
  default     = 3
}

variable "node_disk_gb" {
  type    = number
  default = 20
}

variable "llm_instance_types" {
  description = "Model server pool (Ollama): 2 vCPU / 8 GiB Graviton. Non-burstable types first: LLM inference keeps the CPU busy."
  type        = list(string)
  default     = ["m7g.large", "m6g.large", "t4g.large"]
}

variable "llm_disk_gb" {
  description = "Room for the Ollama image (~2 GB) and the models (~2 GB)."
  type        = number
  default     = 40
}

variable "enable_bedrock" {
  description = "Let the app call Amazon Bedrock (LLM_PROVIDER=bedrock). Off while the account's Bedrock quotas are 0."
  type        = bool
  default     = false
}

variable "admin_principal_arns" {
  description = "Extra IAM users/roles that get cluster-admin through access entries (for example your own IAM user for kubectl from CloudShell). The deploy role is admin already."
  type        = list(string)
  default     = []
}

variable "viewer_principal_arns" {
  description = "IAM users/roles that may only look at Kubernetes objects (AmazonEKSViewPolicy: get/list/watch, pod logs; no Secrets, no exec, no changes)."
  type        = list(string)
  default     = []
}

variable "app_namespace" {
  type    = string
  default = "poc10"
}

variable "app_service_account" {
  type    = string
  default = "rag-chat"
}

variable "history_ttl_days" {
  type    = number
  default = 7
}
