# Atlas QA browser image (Phase 6, ADR-010).
#
# Runs Playwright/Chromium against a workspace preview. Hardening is applied at `docker run` by
# DockerBrowserRunner: it joins ONLY the workspace container's network namespace (loopback, no
# external network), runs as the non-root `pwuser`, drops all capabilities, has a read-only root
# filesystem, and mounts only a fresh artifacts directory — never the source code.
FROM mcr.microsoft.com/playwright:v1.66.1-noble

# playwright-core must match the image's browser build exactly.
WORKDIR /opt/atlas
RUN npm init -y >/dev/null \
 && npm install --no-audit --no-fund --omit=dev playwright-core@1.66.1 \
 && npm cache clean --force

COPY qa-runner.mjs /opt/atlas/qa-runner.mjs
RUN chmod 0444 /opt/atlas/qa-runner.mjs

ENV HOME=/tmp \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production

LABEL org.opencontainers.image.title="atlas-qa-browser" \
      atlas.image.version="1"

USER pwuser
WORKDIR /tmp
