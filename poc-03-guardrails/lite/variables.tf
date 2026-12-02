variable "region" {
  type    = string
  default = "ap-south-1"
}

variable "name_prefix" {
  type    = string
  default = "genai-poc03-lite"
}

variable "grounding_threshold" {
  description = "Contextual grounding: answers scoring below this (0-0.99) are blocked."
  type        = number
  default     = 0.75
}

variable "relevance_threshold" {
  description = "Contextual grounding: answers less relevant to the question than this are blocked."
  type        = number
  default     = 0.75
}
