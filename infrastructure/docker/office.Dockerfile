# syntax=docker/dockerfile:1.7
# Atlas office (ADR-017): the static Vue build served by an unprivileged nginx that proxies the
# API on the same origin (cookies stay SameSite=Strict). In AWS the same files go to S3 behind
# CloudFront, which routes /api and /socket.io to the API.
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile && pnpm turbo run build --filter=@atlas/office

FROM nginxinc/nginx-unprivileged:1.29-alpine AS office
COPY infrastructure/docker/office-nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/apps/office/dist /usr/share/nginx/html
EXPOSE 8080
