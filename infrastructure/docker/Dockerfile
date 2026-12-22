# syntax=docker/dockerfile:1.7
# Atlas service images (ADR-017). One build of the monorepo, two runtime targets:
#   docker build -f infrastructure/docker/Dockerfile --target api    -t atlas-api .
#   docker build -f infrastructure/docker/Dockerfile --target worker -t atlas-worker .
# Images contain no secrets: settings come from the environment (or *_FILE secrets) at runtime.

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /src
COPY . .
# Release-age protection and denied install scripts apply here as on developer machines.
RUN pnpm install --frozen-lockfile \
 && pnpm turbo run build --filter=@atlas/api... --filter=@atlas/worker... \
 && pnpm --filter @atlas/api deploy --prod --legacy /out/api \
 && pnpm --filter @atlas/worker deploy --prod --legacy /out/worker

FROM ${NODE_IMAGE} AS runtime-base
# Amazon RDS certificate authorities, so PostgreSQL connections can use sslmode=verify-full.
# (Its own world-readable directory: ADD would create missing parents owner-only.)
RUN install -d -m 0755 /opt/atlas/certs
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /opt/atlas/certs/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/opt/atlas/certs/rds-global-bundle.pem
ENV NODE_ENV=production \
    STORAGE_ROOT=/data/storage \
    WORKSPACE_ROOT=/data/workspaces \
    TEMPLATES_DIR=/app/templates
WORKDIR /app/service
COPY --from=build /src/templates /app/templates
RUN mkdir -p /data && chown node:node /data

# API: HTTP API, realtime gateway, planning workflows. Stateless apart from /data when using
# local storage; with STORAGE_DRIVER=s3 and EXECUTION_MODE=queue it keeps no local state.
FROM runtime-base AS api
ARG ATLAS_VERSION=dev
ENV ATLAS_VERSION=${ATLAS_VERSION} APP_HOST=0.0.0.0 APP_PORT=3000
COPY --from=build --chown=node:node /out/api /app/service
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.APP_PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server.js"]

# Migrations as a one-off task:
#   docker run --rm -e DATABASE_URL=... atlas-api node node_modules/@atlas/database/dist/migrate-cli.js
# (The database package is an API dependency and ships its migrations.)

# Worker: executes queued jobs and controls workspace containers, so it needs the Docker CLI and
# access to a Docker daemon (the host's socket on a dedicated workspace host; ADR-017).
FROM docker:29-cli AS docker-cli
FROM runtime-base AS worker
ARG ATLAS_VERSION=dev
ENV ATLAS_VERSION=${ATLAS_VERSION}
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build --chown=node:node /out/worker /app/service
USER node
CMD ["node", "dist/main.js"]
