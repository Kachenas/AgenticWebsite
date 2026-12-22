# Infrastructure

Atlas runs locally by default (`pnpm infra:up`, `pnpm dev:api`). This folder prepares the split
deployment described in [ADR-017](../docs/adr/ADR-017-remote-execution-aws-readiness.md).

| Path                              | What it is                                                        |
| --------------------------------- | ----------------------------------------------------------------- |
| `docker/Dockerfile`               | `api` and `worker` images from one monorepo build                 |
| `docker/office.Dockerfile`        | The office as static files behind nginx (same-origin API proxy)   |
| `docker/compose.stack.yaml`       | Office, API (queue mode), worker, PostgreSQL, Redis as containers |
| `terraform/`                      | AWS: network with controlled egress, data stores, ECS, CloudFront |
| `../.github/workflows/ci.yml`     | Checks, integration tests, Terraform validation, image builds     |
| `../.github/workflows/deploy.yml` | Manual, per-environment release of images and the office          |

## Running the split locally

1. Queue mode without containers: run the API with `EXECUTION_MODE=queue` and a worker with
   `pnpm --filter @atlas/worker dev`. The API queues developer, QA, and delivery work; the worker
   executes it. Both read the root `.env`.
2. Everything in containers:

   ```sh
   export ATLAS_ACCESS_TOKEN=$(openssl rand -base64 36)
   export WORKSPACE_HOST_SECRET=$(openssl rand -hex 32)
   export WORKSPACE_HOST_DIR=/absolute/path/for/workspaces   # same path on host and in worker
   docker compose -f infrastructure/docker/compose.stack.yaml up --build
   ```

   Open http://localhost:8080. The worker uses the host's Docker socket (root-equivalent): run
   this only on a machine you dedicate to it.

## AWS

Nothing here is applied automatically. An operator with AWS credentials does it once per
environment:

1. Create an encrypted, versioned S3 bucket for Terraform state; copy
   `terraform/environments/<env>.backend.hcl.example` and `<env>.tfvars.example` without the
   `.example` suffix and fill them in (ACM certificates, domain, repository, image URIs).
2. Build and push a first set of images to ECR (`atlas/api`, `atlas/worker`, `atlas/workspace`,
   `atlas/qa-browser`, one tag), or run the deploy workflow after step 4.
3. `cd infrastructure/terraform && terraform init -backend-config=environments/<env>.backend.hcl`
   then `terraform plan -var-file=environments/<env>.tfvars`. Review the plan, then apply it.
4. Put the model provider key in Secrets Manager (`atlas-<env>/anthropic-api-key`); it is never
   in Terraform state.
5. Create the GitHub environment `<env>` with the variables from
   `terraform output deploy_environment_variables`, and required reviewers for production.
6. Run the **deploy** workflow for the environment. It builds and pushes images, registers task
   definitions, runs migrations, rolls the services, and publishes the office.
7. Read the owner access token from Secrets Manager (`terraform output access_token_secret`)
   and sign in at the office URL.

### What the AWS layout enforces

- The API runs on Fargate in private subnets behind an HTTPS load balancer. The office comes
  from S3 through CloudFront, with the API on the same origin.
- Workspaces run on a dedicated EC2 host whose only route out is AWS Network Firewall
  (allowlist: `var.worker_egress_domains`) and VPC endpoints. Workspace containers have no
  network at all. IMDSv2 with hop limit 1 keeps containers away from instance credentials.
- PostgreSQL (TLS required, managed password) and Redis (TLS and auth token) have no route to
  the internet. Everything at rest is encrypted with a project KMS key.
- The API reaches the workspace host only through an internal load balancer restricted to the
  API's security group, with signed requests.

### Known limits

- There is one workspace host. Scaling out needs workspace-to-host routing.
- The workspace-host endpoint is not TLS-encrypted inside the VPC (it is signed and restricted
  to the API).
- This configuration has been validated, not applied. Review the first plan carefully and
  smoke-test staging before production.
