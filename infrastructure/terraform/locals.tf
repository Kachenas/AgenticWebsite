locals {
  name       = "atlas-${var.environment}"
  production = var.environment == "production"
  office_url = "https://${var.domain_name}"
  api_port   = 3000
  host_port  = 7443
  workspaces = "/var/lib/atlas/workspaces"
  az_count   = length(var.availability_zones)
}

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
