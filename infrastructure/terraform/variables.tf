variable "environment" {
  description = "Environment name; each has its own state, network, and data."
  type        = string
  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be staging or production."
  }
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "availability_zones" {
  description = "Two zones: API, database, and cache span both; workspace hosts use the first."
  type        = list(string)
  validation {
    condition     = length(var.availability_zones) == 2
    error_message = "Exactly two availability zones are required."
  }
}

variable "domain_name" {
  description = "Public host name of the office and API, e.g. atlas.example.com."
  type        = string
}

variable "alb_certificate_arn" {
  description = "ACM certificate (in var.region) for the API load balancer."
  type        = string
}

variable "cloudfront_certificate_arn" {
  description = "ACM certificate in us-east-1 for var.domain_name."
  type        = string
}

variable "api_image" {
  description = "API image URI with an immutable tag or digest (pushed by the deploy workflow)."
  type        = string
}

variable "worker_image" {
  type = string
}

variable "api_desired_count" {
  type    = number
  default = 1
}

variable "worker_instance_type" {
  description = "Workspace host instance type. Workspaces need Docker, so hosts are EC2, not Fargate."
  type        = string
  default     = "m7i.xlarge"
}

variable "workspace_volume_gb" {
  type    = number
  default = 200
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "cache_node_type" {
  type    = string
  default = "cache.t4g.small"
}

variable "worker_egress_domains" {
  description = "Domains workers may reach (TLS SNI allowlist). Workspaces themselves have no network."
  type        = list(string)
  default     = ["api.anthropic.com"]
}

variable "github_repository" {
  description = "owner/name of the repository whose deploy workflow may assume the deploy role."
  type        = string
}

variable "log_retention_days" {
  type    = number
  default = 30
}
