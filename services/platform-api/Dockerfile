FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
WORKDIR /app

# Every workspace's manifest, so that `npm ci` finds the lockfile and the workspaces in
# agreement and installs exactly the locked versions; only the named workspaces get
# installed.
FROM base AS manifests
COPY package.json package-lock.json ./
COPY packages/db/package.json ./packages/db/
COPY packages/oidc/package.json ./packages/oidc/
COPY packages/shared/package.json ./packages/shared/
COPY packages/widgets/package.json ./packages/widgets/
COPY services/auth-gateway/package.json ./services/auth-gateway/
COPY services/paygate/package.json ./services/paygate/
COPY services/platform-api/package.json ./services/platform-api/

FROM manifests AS deps
RUN npm ci --no-audit --no-fund --workspace=services/platform-api --include-workspace-root

# What the service needs at run time, without the compilers and linters of the build.
FROM manifests AS prod-deps
RUN npm ci --omit=dev --no-audit --no-fund --workspace=services/platform-api --include-workspace-root

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY tsconfig.json ./
COPY packages/shared/ ./packages/shared/
COPY packages/db/ ./packages/db/
COPY services/platform-api/ ./services/platform-api/
RUN npm run build --workspace=packages/shared && \
    npm run build --workspace=packages/db && \
    npm run build --workspace=services/platform-api

FROM base AS runner
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 appuser
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/db/dist ./packages/db/dist
COPY --from=builder /app/packages/db/package.json ./packages/db/
COPY --from=builder /app/services/platform-api/dist ./services/platform-api/dist
COPY --from=builder /app/services/platform-api/package.json ./services/platform-api/
# Create and own the licence-root backup directory BEFORE dropping privileges.
# Docker copies an image directory's ownership onto a fresh named volume; with
# no directory here the volume arrives root:root 0755 and the service, running
# as uid 1001, cannot write a single backup file. That failed silently at first
# bootstrap and left the documented backup path empty.
RUN mkdir -p /var/lib/saas-stack/license-roots     && chown -R appuser /var/lib/saas-stack     && chmod 700 /var/lib/saas-stack/license-roots

USER appuser
EXPOSE 3002
CMD ["node", "services/platform-api/dist/index.js"]
