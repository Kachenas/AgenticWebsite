# Images, IAM, ECS services, load balancers, and the office CDN (ADR-017).

# ------------------------------------------------------------------ ECR

resource "aws_ecr_repository" "images" {
  for_each             = toset(["api", "worker", "workspace", "qa-browser"])
  name                 = "atlas/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.atlas.arn
  }
}

resource "aws_ecr_lifecycle_policy" "images" {
  for_each   = aws_ecr_repository.images
  repository = each.value.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 30 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 30 }
      action       = { type = "expire" }
    }]
  })
}

# ------------------------------------------------------------------ logs

resource "aws_cloudwatch_log_group" "service" {
  for_each          = toset(["api", "worker"])
  name              = "/atlas/${var.environment}/${each.key}"
  retention_in_days = var.log_retention_days
  kms_key_id        = aws_kms_key.atlas.arn
}

data "aws_iam_policy_document" "logs_kms" {
  statement {
    sid       = "AllowAccountAdministration"
    actions   = ["kms:*"]
    resources = ["*"]
    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }
  statement {
    sid       = "AllowCloudWatchLogs"
    actions   = ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"]
    resources = ["*"]
    principals {
      type        = "Service"
      identifiers = ["logs.${var.region}.amazonaws.com"]
    }
  }
}

resource "aws_kms_key_policy" "atlas" {
  key_id = aws_kms_key.atlas.id
  policy = data.aws_iam_policy_document.logs_kms.json
}

# ------------------------------------------------------------------ IAM

data "aws_iam_policy_document" "ecs_tasks_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# Pulls images, writes logs, and reads exactly these secrets (injected as environment).
resource "aws_iam_role" "execution" {
  name               = "${local.name}-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["secretsmanager:GetSecretValue"]
        Resource = concat(
          [for s in aws_secretsmanager_secret.app : s.arn],
          [aws_secretsmanager_secret.anthropic.arn, aws_db_instance.main.master_user_secret[0].secret_arn],
        )
      },
      { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.atlas.arn] },
    ]
  })
}

# What the running services may do: read and write their artifacts, nothing else.
data "aws_iam_policy_document" "artifacts" {
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.artifacts.arn}/atlas/*"]
  }
  statement {
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.atlas.arn]
  }
}

resource "aws_iam_role" "api" {
  name               = "${local.name}-api"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "api" {
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.artifacts.json
}

resource "aws_iam_role" "worker_task" {
  name               = "${local.name}-worker-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_assume.json
}

resource "aws_iam_role_policy" "worker_task" {
  role   = aws_iam_role.worker_task.id
  policy = data.aws_iam_policy_document.artifacts.json
}

# Workspace host instances: join the ECS cluster, pull workspace images, SSM for operators.
data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "worker_instance" {
  name               = "${local.name}-worker-instance"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "worker_instance" {
  for_each = toset([
    "service-role/AmazonEC2ContainerServiceforEC2Role",
    "AmazonSSMManagedInstanceCore",
  ])
  role       = aws_iam_role.worker_instance.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/${each.key}"
}

resource "aws_iam_instance_profile" "worker" {
  name = "${local.name}-worker"
  role = aws_iam_role.worker_instance.name
}

# ------------------------------------------------------------------ security groups

resource "aws_security_group" "alb" {
  name        = "${local.name}-alb"
  description = "Public HTTPS to the API"
  vpc_id      = aws_vpc.main.id
  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    description = "To API tasks"
    from_port   = local.api_port
    to_port     = local.api_port
    protocol    = "tcp"
    cidr_blocks = aws_subnet.app[*].cidr_block
  }
}

resource "aws_security_group" "api" {
  name        = "${local.name}-api"
  description = "API tasks"
  vpc_id      = aws_vpc.main.id
  egress {
    description = "HTTPS (model provider via NAT, AWS endpoints) and the workspace host"
    from_port   = 0
    to_port     = 65535
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_vpc_security_group_ingress_rule" "api_from_alb" {
  security_group_id            = aws_security_group.api.id
  referenced_security_group_id = aws_security_group.alb.id
  from_port                    = local.api_port
  to_port                      = local.api_port
  ip_protocol                  = "tcp"
}

resource "aws_security_group" "worker" {
  name        = "${local.name}-worker"
  description = "Workspace hosts"
  vpc_id      = aws_vpc.main.id
  egress {
    description = "Through the firewall allowlist and VPC endpoints only"
    from_port   = 0
    to_port     = 65535
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Only the API reaches the workspace host protocol (signed requests on top).
resource "aws_vpc_security_group_ingress_rule" "worker_from_api" {
  security_group_id            = aws_security_group.worker.id
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = local.host_port
  to_port                      = local.host_port
  ip_protocol                  = "tcp"
}

# ------------------------------------------------------------------ ECS cluster

resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

locals {
  database_url = "postgresql://atlas@${aws_db_instance.main.address}:5432/atlas?sslmode=verify-full"
  redis_url    = "rediss://default@${aws_elasticache_replication_group.main.primary_endpoint_address}:6379"
  common_environment = [
    { name = "NODE_ENV", value = "production" },
    { name = "DATABASE_URL", value = local.database_url },
    { name = "REDIS_URL", value = local.redis_url },
    { name = "EXECUTION_MODE", value = "queue" },
    { name = "STORAGE_DRIVER", value = "s3" },
    { name = "S3_BUCKET", value = aws_s3_bucket.artifacts.bucket },
    { name = "S3_REGION", value = var.region },
    { name = "S3_PREFIX", value = "atlas/${var.environment}" },
    { name = "S3_KMS_KEY_ID", value = aws_kms_key.atlas.arn },
    { name = "WORKSPACE_IMAGE", value = "${aws_ecr_repository.images["workspace"].repository_url}:${local.image_tag}" },
    { name = "QA_BROWSER_IMAGE", value = "${aws_ecr_repository.images["qa-browser"].repository_url}:${local.image_tag}" },
  ]
  common_secrets = [
    { name = "DATABASE_PASSWORD", valueFrom = "${aws_db_instance.main.master_user_secret[0].secret_arn}:password::" },
    { name = "REDIS_PASSWORD", valueFrom = aws_secretsmanager_secret.app["redis-auth-token"].arn },
    { name = "ANTHROPIC_API_KEY", valueFrom = aws_secretsmanager_secret.anthropic.arn },
    { name = "WORKSPACE_HOST_SECRET", valueFrom = aws_secretsmanager_secret.app["workspace-host-secret"].arn },
  ]
  # The deploy workflow passes images by tag; workspace images share the release tag.
  image_tag = element(split(":", var.api_image), length(split(":", var.api_image)) - 1)
}

# ------------------------------------------------------------------ API (Fargate behind an ALB)

resource "aws_lb" "api" {
  name                       = "${local.name}-api"
  load_balancer_type         = "application"
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.alb.id]
  drop_invalid_header_fields = true
  enable_deletion_protection = local.production
}

resource "aws_lb_target_group" "api" {
  name        = "${local.name}-api"
  port        = local.api_port
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id
  health_check {
    path    = "/ready"
    matcher = "200"
  }
  # Socket.IO long polling needs a sticky client.
  stickiness {
    type    = "lb_cookie"
    enabled = true
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.api.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.alb_certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

resource "aws_ecs_task_definition" "api" {
  family                   = "${local.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.api.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name                   = "api"
    image                  = var.api_image
    essential              = true
    portMappings           = [{ containerPort = local.api_port, protocol = "tcp" }]
    readonlyRootFilesystem = true
    mountPoints            = [{ sourceVolume = "tmp", containerPath = "/tmp" }, { sourceVolume = "data", containerPath = "/data" }]
    environment = concat(local.common_environment, [
      { name = "APP_HOST", value = "0.0.0.0" },
      { name = "APP_PORT", value = tostring(local.api_port) },
      { name = "OFFICE_ORIGIN", value = local.office_url },
      { name = "AI_PROVIDER", value = "anthropic" },
      { name = "WORKSPACE_PROVIDER", value = "remote" },
      { name = "WORKSPACE_HOST_URL", value = "http://${aws_lb.workspace_host.dns_name}:${local.host_port}" },
    ])
    secrets = concat(local.common_secrets, [
      { name = "ATLAS_ACCESS_TOKEN", valueFrom = aws_secretsmanager_secret.app["atlas-access-token"].arn },
    ])
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.service["api"].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "api"
      }
    }
  }])
  volume {
    name = "tmp"
  }
  volume {
    name = "data"
  }
}

resource "aws_ecs_service" "api" {
  name            = "api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = var.api_desired_count
  launch_type     = "FARGATE"
  network_configuration {
    subnets          = aws_subnet.app[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = local.api_port
  }
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  depends_on = [aws_lb_listener.https]
  # Releases register new task definition revisions (deploy workflow); Terraform owns the rest.
  lifecycle {
    ignore_changes = [task_definition]
  }
}

# ------------------------------------------------------------------ workers (EC2 workspace hosts)

data "aws_ssm_parameter" "ecs_ami" {
  name = "/aws/service/ecs/optimized-ami/amazon-linux-2023/recommended/image_id"
}

resource "aws_launch_template" "worker" {
  name_prefix   = "${local.name}-worker-"
  image_id      = data.aws_ssm_parameter.ecs_ami.value
  instance_type = var.worker_instance_type
  iam_instance_profile {
    arn = aws_iam_instance_profile.worker.arn
  }
  vpc_security_group_ids = [aws_security_group.worker.id]
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1 # containers cannot reach instance credentials
  }
  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = var.workspace_volume_gb
      volume_type = "gp3"
      encrypted   = true
      kms_key_id  = aws_kms_key.atlas.arn
    }
  }
  user_data = base64encode(templatefile("${path.module}/worker-user-data.sh", {
    cluster        = aws_ecs_cluster.main.name
    workspaces     = local.workspaces
    region         = var.region
    registry       = split("/", aws_ecr_repository.images["workspace"].repository_url)[0]
    workspace_repo = aws_ecr_repository.images["workspace"].repository_url
    browser_repo   = aws_ecr_repository.images["qa-browser"].repository_url
    image_tag      = local.image_tag
  }))
}

# One workspace host: a project's workspace lives on the host that created it (ADR-017). Scaling
# out needs workspace-to-host routing, which is future work.
resource "aws_autoscaling_group" "worker" {
  name                = "${local.name}-worker"
  min_size            = 1
  max_size            = 1
  desired_capacity    = 1
  vpc_zone_identifier = [aws_subnet.worker.id]
  launch_template {
    id      = aws_launch_template.worker.id
    version = "$Latest"
  }
  target_group_arns = [aws_lb_target_group.workspace_host.arn]
  tag {
    key                 = "AmazonECSManaged"
    value               = "true"
    propagate_at_launch = true
  }
}

resource "aws_ecs_capacity_provider" "worker" {
  name = "${local.name}-worker"
  auto_scaling_group_provider {
    auto_scaling_group_arn = aws_autoscaling_group.worker.arn
  }
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name       = aws_ecs_cluster.main.name
  capacity_providers = [aws_ecs_capacity_provider.worker.name, "FARGATE"]
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${local.name}-worker"
  requires_compatibilities = ["EC2"]
  network_mode             = "host"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.worker_task.arn
  container_definitions = jsonencode([{
    name      = "worker"
    image     = var.worker_image
    essential = true
    # Controls workspace containers through the host's Docker; the host is dedicated to this.
    user              = "root"
    memoryReservation = 1024
    environment = concat(local.common_environment, [
      { name = "AI_PROVIDER", value = "anthropic" },
      { name = "WORKSPACE_ROOT", value = local.workspaces },
      { name = "WORKSPACE_HOST_PORT", value = tostring(local.host_port) },
      { name = "WORKSPACE_HOST_BIND", value = "0.0.0.0" },
      { name = "WORKER_NAME", value = "${local.name}-worker" },
    ])
    secrets = local.common_secrets
    mountPoints = [
      { sourceVolume = "docker", containerPath = "/var/run/docker.sock" },
      { sourceVolume = "workspaces", containerPath = local.workspaces },
    ]
    stopTimeout = 60
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.service["worker"].name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "worker"
      }
    }
  }])
  volume {
    name      = "docker"
    host_path = "/var/run/docker.sock"
  }
  volume {
    name      = "workspaces"
    host_path = local.workspaces
  }
}

resource "aws_ecs_service" "worker" {
  name            = "worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker.arn
  desired_count   = 1
  capacity_provider_strategy {
    capacity_provider = aws_ecs_capacity_provider.worker.name
    weight            = 1
  }
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  # Releases register new task definition revisions (deploy workflow); Terraform owns the rest.
  lifecycle {
    ignore_changes = [task_definition]
  }
}

# Private TCP endpoint of the workspace host, reachable only from the API's security group.
resource "aws_lb" "workspace_host" {
  name               = "${local.name}-wshost"
  load_balancer_type = "network"
  internal           = true
  subnets            = [aws_subnet.worker.id]
  security_groups    = [aws_security_group.workspace_host_lb.id]
}

resource "aws_security_group" "workspace_host_lb" {
  name        = "${local.name}-wshost-lb"
  description = "Workspace host endpoint, from the API only"
  vpc_id      = aws_vpc.main.id
  ingress {
    from_port       = local.host_port
    to_port         = local.host_port
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id]
  }
  egress {
    from_port   = local.host_port
    to_port     = local.host_port
    protocol    = "tcp"
    cidr_blocks = [aws_subnet.worker.cidr_block]
  }
}

resource "aws_vpc_security_group_ingress_rule" "worker_from_host_lb" {
  security_group_id            = aws_security_group.worker.id
  referenced_security_group_id = aws_security_group.workspace_host_lb.id
  from_port                    = local.host_port
  to_port                      = local.host_port
  ip_protocol                  = "tcp"
}

resource "aws_lb_target_group" "workspace_host" {
  name        = "${local.name}-wshost"
  port        = local.host_port
  protocol    = "TCP"
  target_type = "instance"
  vpc_id      = aws_vpc.main.id
  health_check {
    protocol = "HTTP"
    path     = "/health"
  }
}

resource "aws_lb_listener" "workspace_host" {
  load_balancer_arn = aws_lb.workspace_host.arn
  port              = local.host_port
  protocol          = "TCP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.workspace_host.arn
  }
}

# ------------------------------------------------------------------ office (S3 + CloudFront, same origin as the API)

resource "aws_cloudfront_origin_access_control" "office" {
  name                              = "${local.name}-office"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "all_viewer" {
  name = "Managed-AllViewerExceptHostHeader"
}

data "aws_cloudfront_response_headers_policy" "security" {
  name = "Managed-SecurityHeadersPolicy"
}

resource "aws_cloudfront_function" "strip_api_prefix" {
  name    = "${local.name}-strip-api"
  runtime = "cloudfront-js-2.0"
  code    = <<-JS
    function handler(event) {
      var request = event.request;
      request.uri = request.uri.replace(/^\/api/, "") || "/";
      return request;
    }
  JS
}

resource "aws_cloudfront_distribution" "office" {
  enabled             = true
  aliases             = [var.domain_name]
  default_root_object = "index.html"
  price_class         = "PriceClass_100"

  origin {
    origin_id                = "office"
    domain_name              = aws_s3_bucket.office.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.office.id
  }

  origin {
    origin_id   = "api"
    domain_name = aws_lb.api.dns_name
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id           = "office"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = data.aws_cloudfront_response_headers_policy.security.id
  }

  ordered_cache_behavior {
    path_pattern             = "/api/*"
    target_origin_id         = "api"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.strip_api_prefix.arn
    }
  }

  ordered_cache_behavior {
    path_pattern             = "/socket.io/*"
    target_origin_id         = "api"
    viewer_protocol_policy   = "https-only"
    allowed_methods          = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer.id
  }

  # Single-page application: unknown paths serve index.html.
  custom_error_response {
    error_code         = 403
    response_code      = 200
    response_page_path = "/index.html"
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.cloudfront_certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
}

resource "aws_s3_bucket_policy" "office" {
  bucket = aws_s3_bucket.office.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "CloudFrontRead"
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.office.arn}/*"
      Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.office.arn } }
    }]
  })
}

# ------------------------------------------------------------------ CI/CD (GitHub OIDC, per environment)

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "deploy_assume" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Only the deploy workflow running in this GitHub environment (which can require reviewers).
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repository}:environment:${var.environment}"]
    }
  }
}

resource "aws_iam_role" "deploy" {
  name               = "${local.name}-deploy"
  assume_role_policy = data.aws_iam_policy_document.deploy_assume.json
}

resource "aws_iam_role_policy" "deploy" {
  role = aws_iam_role.deploy.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
      {
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage"]
        Resource = [for r in aws_ecr_repository.images : r.arn]
      },
      {
        Effect    = "Allow"
        Action    = ["ecs:DescribeServices", "ecs:UpdateService", "ecs:RunTask", "ecs:DescribeTasks"]
        Resource  = "*"
        Condition = { ArnEquals = { "ecs:cluster" = aws_ecs_cluster.main.arn } }
      },
      # Task definitions are not cluster-scoped resources.
      { Effect = "Allow", Action = ["ecs:RegisterTaskDefinition", "ecs:DescribeTaskDefinition"], Resource = "*" },
      { Effect = "Allow", Action = ["iam:PassRole"], Resource = [aws_iam_role.execution.arn, aws_iam_role.api.arn, aws_iam_role.worker_task.arn] },
      { Effect = "Allow", Action = ["s3:PutObject", "s3:DeleteObject", "s3:ListBucket"], Resource = [aws_s3_bucket.office.arn, "${aws_s3_bucket.office.arn}/*"] },
      { Effect = "Allow", Action = ["cloudfront:CreateInvalidation"], Resource = aws_cloudfront_distribution.office.arn },
      # Pre-pull new workspace images on the workspace host (see worker-user-data.sh).
      { Effect = "Allow", Action = ["ssm:SendCommand"], Resource = "arn:${data.aws_partition.current.partition}:ssm:${var.region}::document/AWS-RunShellScript" },
      {
        Effect    = "Allow"
        Action    = ["ssm:SendCommand"]
        Resource  = "arn:${data.aws_partition.current.partition}:ec2:${var.region}:${data.aws_caller_identity.current.account_id}:instance/*"
        Condition = { StringEquals = { "aws:ResourceTag/aws:autoscaling:groupName" = aws_autoscaling_group.worker.name } }
      },
    ]
  })
}
