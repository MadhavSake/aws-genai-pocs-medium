variable "name" {
  description = "Name prefix of every resource (genai-poc0*: what the deploy role may manage)."
  type        = string
}

variable "enforcement_mode" {
  description = "ENFORCE blocks calls; LOG_ONLY only records what would have happened."
  type        = string
  default     = "ENFORCE"
  validation {
    condition     = contains(["ENFORCE", "LOG_ONLY"], var.enforcement_mode)
    error_message = "Use ENFORCE or LOG_ONLY."
  }
}

variable "policies" {
  description = "Cedar policies: name => statement. __GATEWAY__ is replaced by the gateway ARN."
  type        = map(string)
}

variable "users" {
  description = "Demo users: username (= employee ID) => Cognito group. Passwords are set at test time, never stored."
  type        = map(string)
  default = {
    E1001 = "employees"
    E1002 = "managers"
    E1003 = "hr"
  }
}

variable "log_retention_days" {
  type    = number
  default = 7
}

# The switches below exist for a troubleshooting lab. Leave the defaults elsewhere.
variable "tools_reserved_concurrency" {
  description = "-1 = no reservation. 0 stops the function."
  type        = number
  default     = -1
}

variable "tools_handler" {
  type    = string
  default = "index.handler"
}

variable "allowed_client_ids" {
  description = "Token client IDs the gateway accepts. Null = this module's own app client."
  type        = list(string)
  default     = null
}
