# syntax=docker/dockerfile:1.7

# ---------------------------------------------------------------------------
# Stage 1: Builder — install workspace dependencies, compile TypeScript + Vite
# ---------------------------------------------------------------------------
FROM node:24-slim AS builder

WORKDIR /app

# Copy workspace manifests first for deterministic layer caching.
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/core/package.json ./packages/core/package.json
COPY packages/acp-adapter/package.json ./packages/acp-adapter/package.json

RUN npm ci --no-audit --no-fund

COPY packages ./packages
COPY apps ./apps

RUN npm run build && npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 2: Runtime — minimal non-root Node 24 LTS image (amd64 & arm64)
# ---------------------------------------------------------------------------
FROM node:24-slim AS runtime

ARG DESK_UID=1000
ARG DESK_GID=1000

LABEL org.opencontainers.image.title="NAS Copilot Desk" \
      org.opencontainers.image.description="Self-hosted, mobile-first multi-agent coding control plane behind Tailscale Serve." \
      org.opencontainers.image.source="https://github.com/hyeonsangjeon/nas-copilot-desk"

# Install minimal runtime tools required for Git worktrees, SSH remotes, and HTTPS/CLI fetches.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    openssh-client \
    curl \
  && rm -rf /var/lib/apt/lists/*

# Create a non-root 'desk' user/group (default 1000:1000; supports custom UID/GID
# including pre-existing GIDs such as Synology DSM 'users' GID 100).
RUN set -eux; \
  test "${DESK_UID}" -ne 0; \
  test "${DESK_GID}" -ne 0; \
  if id -u node >/dev/null 2>&1; then userdel -r node; fi; \
  if getent group node >/dev/null 2>&1; then groupdel node; fi; \
  if ! getent group "${DESK_GID}" >/dev/null 2>&1; then \
    groupadd --gid "${DESK_GID}" desk; \
  fi; \
  if ! getent passwd "${DESK_UID}" >/dev/null 2>&1; then \
    useradd --uid "${DESK_UID}" --gid "${DESK_GID}" --home-dir /home/desk --create-home --shell /bin/bash desk; \
  fi; \
  mkdir -p /workspaces /runtime /home/desk; \
  chown -R "${DESK_UID}:${DESK_GID}" /workspaces /runtime /home/desk

WORKDIR /app

# Copy compiled server, web PWA bundle, workspace packages, and pruned production node_modules.
# Application files stay owned by root (world-readable/executable) so the runtime user cannot mutate them.
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
COPY --from=builder /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder /app/apps/server/dist ./apps/server/dist
COPY --from=builder /app/dist/web ./dist/web

ENV HOME=/home/desk \
    PATH="/home/desk/.local/share/nas-copilot-desk/copilot-cli/node_modules/.bin:/home/desk/.local/bin:/app/node_modules/.bin:${PATH}" \
    NODE_ENV=production \
    DESK_HOST=127.0.0.1 \
    DESK_PORT=3000

USER desk

# Checks /health over DESK_UNIX_SOCKET when configured, or loopback TCP otherwise.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "--input-type=module", "-e", "import http from 'node:http'; const sock = (process.env.DESK_UNIX_SOCKET || '').trim(); const opts = sock ? { socketPath: sock, path: '/health' } : { hostname: process.env.DESK_HOST || '127.0.0.1', port: Number(process.env.PORT || process.env.DESK_PORT || 3000), path: '/health' }; const req = http.get(opts, (res) => { res.resume(); process.exit(res.statusCode === 200 ? 0 : 1); }); req.setTimeout(3000, () => { req.destroy(); process.exit(1); }); req.on('error', () => process.exit(1));"]

CMD ["node", "apps/server/dist/index.js"]
