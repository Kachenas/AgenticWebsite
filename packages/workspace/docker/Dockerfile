# Atlas agent workspace image (Phase 5, ADR-009).
#
# Agent-generated code runs here, so the container is treated as an untrusted workload
# (PROJECT.md §9, ARCHITECTURE.md §11.2). Hardening is applied at `docker run` time by
# LocalDockerWorkspaceProvider: non-root user, no network, all capabilities dropped,
# no-new-privileges, read-only root filesystem, CPU/memory/pids limits, and a single bind
# mount for the assigned workspace. This image only supplies the toolchain.
FROM node:24-alpine

# git: branches/worktrees and diffs run inside the container, never on the host, because a
# hostile repository can execute code through git hooks or config.
# tini: PID 1 reaps zombies. Cancellation uses killall.mjs, which spares tini's keep-alive child.
RUN apk add --no-cache git tini \
 && rm -rf /var/cache/apk/*

COPY gitconfig /etc/gitconfig
COPY fsops.mjs killall.mjs static-server.mjs /opt/atlas/
RUN chmod 0444 /etc/gitconfig /opt/atlas/fsops.mjs /opt/atlas/killall.mjs /opt/atlas/static-server.mjs

# /tmp is a size-limited tmpfs at runtime; everything writable lives there or in /workspace.
ENV HOME=/tmp/home \
    NPM_CONFIG_CACHE=/tmp/npm-cache \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    CI=1 \
    NO_COLOR=1

LABEL org.opencontainers.image.title="atlas-workspace" \
      atlas.image.version="2"

USER 10001:10001
WORKDIR /workspace
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["sleep", "infinity"]
