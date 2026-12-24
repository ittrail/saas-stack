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
RUN npm ci --no-audit --no-fund --workspace=services/auth-gateway --include-workspace-root

# What the service needs at run time, without the compilers and linters of the build.
FROM manifests AS prod-deps
RUN npm ci --omit=dev --no-audit --no-fund --workspace=services/auth-gateway --include-workspace-root

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY tsconfig.json ./
COPY packages/shared/ ./packages/shared/
COPY packages/db/ ./packages/db/
COPY services/auth-gateway/ ./services/auth-gateway/
RUN npm run build --workspace=packages/shared && \
    npm run build --workspace=packages/db && \
    npm run build --workspace=services/auth-gateway

FROM base AS runner
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 appuser
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/db/dist ./packages/db/dist
COPY --from=builder /app/packages/db/package.json ./packages/db/
COPY --from=builder /app/services/auth-gateway/dist ./services/auth-gateway/dist
COPY --from=builder /app/services/auth-gateway/package.json ./services/auth-gateway/

# What Keycloak and Postgres need from this release: the login, account and email theme,
# the database's first-start script and its migrations. `stack-files /out` hands them to
# the volumes those containers mount (deploy/compose.yaml, service stack-files). The /out
# folders belong to appuser, so a fresh volume mounted there is writable without root.
COPY keycloak/themes/saas-stack/ /opt/saas-stack/keycloak-themes/saas-stack/
COPY database/migrations/ /opt/saas-stack/migrations/
COPY database/init-db.sql /opt/saas-stack/init/init-db.sql
COPY services/auth-gateway/stack-files.sh /usr/local/bin/stack-files
RUN chmod 0755 /usr/local/bin/stack-files && \
    mkdir -p /out/theme /out/migrations /out/init && \
    chown appuser /out/theme /out/migrations /out/init && \
    chmod 0755 /out /out/theme /out/migrations /out/init
USER appuser
EXPOSE 3000 3010
CMD ["node", "services/auth-gateway/dist/index.js"]
