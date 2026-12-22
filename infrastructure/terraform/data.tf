# PostgreSQL, Redis, S3, KMS, and secrets (ADR-017).

resource "aws_kms_key" "atlas" {
  description             = "${local.name}: storage, database, cache, secrets, logs"
  enable_key_rotation     = true
  deletion_window_in_days = 30
}

resource "aws_kms_alias" "atlas" {
  name          = "alias/${local.name}"
  target_key_id = aws_kms_key.atlas.id
}

# ------------------------------------------------------------------ PostgreSQL

resource "aws_db_subnet_group" "main" {
  name       = local.name
  subnet_ids = aws_subnet.data[*].id
}

resource "aws_security_group" "database" {
  name        = "${local.name}-database"
  description = "PostgreSQL from the API and workers only"
  vpc_id      = aws_vpc.main.id
  ingress {
    description     = "PostgreSQL"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id, aws_security_group.worker.id]
  }
}

resource "aws_db_parameter_group" "main" {
  name   = local.name
  family = "postgres17"
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
}

resource "aws_db_instance" "main" {
  identifier                    = local.name
  engine                        = "postgres"
  engine_version                = "17"
  instance_class                = var.db_instance_class
  allocated_storage             = 50
  max_allocated_storage         = 500
  storage_encrypted             = true
  kms_key_id                    = aws_kms_key.atlas.arn
  db_name                       = "atlas"
  username                      = "atlas"
  manage_master_user_password   = true
  master_user_secret_kms_key_id = aws_kms_key.atlas.arn
  db_subnet_group_name          = aws_db_subnet_group.main.name
  vpc_security_group_ids        = [aws_security_group.database.id]
  parameter_group_name          = aws_db_parameter_group.main.name
  multi_az                      = local.production
  backup_retention_period       = local.production ? 14 : 3
  deletion_protection           = local.production
  skip_final_snapshot           = !local.production
  final_snapshot_identifier     = local.production ? "${local.name}-final" : null
  auto_minor_version_upgrade    = true
  publicly_accessible           = false
  copy_tags_to_snapshot         = true
}

# ------------------------------------------------------------------ Redis (BullMQ queues)

resource "aws_elasticache_subnet_group" "main" {
  name       = local.name
  subnet_ids = aws_subnet.data[*].id
}

resource "aws_security_group" "cache" {
  name        = "${local.name}-cache"
  description = "Redis from the API and workers only"
  vpc_id      = aws_vpc.main.id
  ingress {
    description     = "Redis (TLS)"
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id, aws_security_group.worker.id]
  }
}

resource "random_password" "redis" {
  length  = 48
  special = false
}

resource "aws_elasticache_replication_group" "main" {
  replication_group_id       = local.name
  description                = "Atlas job queue"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = var.cache_node_type
  num_cache_clusters         = local.production ? 2 : 1
  automatic_failover_enabled = local.production
  subnet_group_name          = aws_elasticache_subnet_group.main.name
  security_group_ids         = [aws_security_group.cache.id]
  at_rest_encryption_enabled = true
  kms_key_id                 = aws_kms_key.atlas.arn
  transit_encryption_enabled = true
  auth_token                 = random_password.redis.result
  snapshot_retention_limit   = local.production ? 7 : 0
}

# ------------------------------------------------------------------ S3: artifacts and the office

resource "aws_s3_bucket" "artifacts" {
  bucket_prefix = "${local.name}-artifacts-"
  force_destroy = false
}

resource "aws_s3_bucket" "office" {
  bucket_prefix = "${local.name}-office-"
}

resource "aws_s3_bucket_public_access_block" "all" {
  for_each                = { artifacts = aws_s3_bucket.artifacts.id, office = aws_s3_bucket.office.id }
  bucket                  = each.value
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "all" {
  for_each = { artifacts = aws_s3_bucket.artifacts.id, office = aws_s3_bucket.office.id }
  bucket   = each.value
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.atlas.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  versioning_configuration {
    status = "Enabled"
  }
}

# TLS only.
resource "aws_s3_bucket_policy" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyInsecureTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.artifacts.arn, "${aws_s3_bucket.artifacts.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}

# ------------------------------------------------------------------ secrets

# Values are generated here and never output; services receive them as ECS secrets.
resource "random_password" "access_token" {
  length  = 48
  special = false
}

resource "random_password" "workspace_host" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret" "app" {
  for_each   = toset(["atlas-access-token", "workspace-host-secret", "redis-auth-token"])
  name       = "${local.name}/${each.key}"
  kms_key_id = aws_kms_key.atlas.arn
}

resource "aws_secretsmanager_secret_version" "app" {
  for_each = {
    "atlas-access-token"    = random_password.access_token.result
    "workspace-host-secret" = random_password.workspace_host.result
    "redis-auth-token"      = random_password.redis.result
  }
  secret_id     = aws_secretsmanager_secret.app[each.key].id
  secret_string = each.value
}

# The Anthropic key is set by an operator (never in Terraform state):
#   aws secretsmanager put-secret-value --secret-id atlas-<env>/anthropic-api-key --secret-string ...
resource "aws_secretsmanager_secret" "anthropic" {
  name       = "${local.name}/anthropic-api-key"
  kms_key_id = aws_kms_key.atlas.arn
}
