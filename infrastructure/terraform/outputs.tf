output "office_url" {
  value = local.office_url
}

output "cloudfront_domain_name" {
  description = "Point var.domain_name at this (CNAME or alias)."
  value       = aws_cloudfront_distribution.office.domain_name
}

output "ecr_repositories" {
  value = { for k, r in aws_ecr_repository.images : k => r.repository_url }
}

output "office_bucket" {
  value = aws_s3_bucket.office.bucket
}

output "deploy_role_arn" {
  description = "Set as the AWS_DEPLOY_ROLE_ARN variable of the matching GitHub environment."
  value       = aws_iam_role.deploy.arn
}

output "ecs_cluster" {
  value = aws_ecs_cluster.main.name
}

output "migration_task" {
  description = "Run migrations with the API task definition and this command override."
  value = {
    task_definition = aws_ecs_task_definition.api.family
    command         = ["node", "node_modules/@atlas/database/dist/migrate-cli.js"]
    subnets         = aws_subnet.app[*].id
    security_group  = aws_security_group.api.id
  }
}

output "access_token_secret" {
  description = "Secrets Manager id of the owner access token (read it with the AWS CLI; never output)."
  value       = aws_secretsmanager_secret.app["atlas-access-token"].name
}

output "deploy_environment_variables" {
  description = "Variables for the GitHub environment used by the deploy workflow."
  value = {
    AWS_REGION                 = var.region
    AWS_DEPLOY_ROLE_ARN        = aws_iam_role.deploy.arn
    APP_SUBNETS                = join(",", aws_subnet.app[*].id)
    API_SECURITY_GROUP         = aws_security_group.api.id
    OFFICE_BUCKET              = aws_s3_bucket.office.bucket
    CLOUDFRONT_DISTRIBUTION_ID = aws_cloudfront_distribution.office.id
  }
}
