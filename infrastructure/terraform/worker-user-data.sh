#!/bin/bash
# Workspace host bootstrap (ADR-017): join the ECS cluster, prepare the workspace directory, and
# pre-pull the workspace and QA browser images (workers never build images in production).
set -euo pipefail

cat >> /etc/ecs/ecs.config <<CONFIG
ECS_CLUSTER=${cluster}
ECS_ENABLE_CONTAINER_METADATA=true
ECS_AWSVPC_BLOCK_IMDS=true
CONFIG

install -d -m 0700 -o root -g root ${workspaces}

aws ecr get-login-password --region ${region} | docker login --username AWS --password-stdin ${registry}
docker pull ${workspace_repo}:${image_tag}
docker pull ${browser_repo}:${image_tag}
