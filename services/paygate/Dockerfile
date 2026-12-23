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
RUN npm ci --no-audit --no-fund --workspace=services/paygate --workspace=packages/widgets --include-workspace-root

# What the service needs at run time, without the compilers and linters of the build.
FROM manifests AS prod-deps
RUN npm ci --omit=dev --no-audit --no-fund --workspace=services/paygate --workspace=packages/widgets --include-workspace-root

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY tsconfig.json ./
COPY packages/shared/ ./packages/shared/
COPY packages/db/ ./packages/db/
COPY packages/widgets/ ./packages/widgets/
COPY services/paygate/ ./services/paygate/
RUN npm run build --workspace=packages/shared && \
    npm run build --workspace=packages/db && \
    npm run build --workspace=packages/widgets && \
    npm run build --workspace=services/paygate

FROM base AS runner
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 appuser
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/db/dist ./packages/db/dist
COPY --from=builder /app/packages/db/package.json ./packages/db/
COPY --from=builder /app/services/paygate/dist ./services/paygate/dist
COPY --from=builder /app/services/paygate/package.json ./services/paygate/
# The font every mail attachment is set in (order S25, SIL OFL — OFL.txt
# beside it); pdf-document.ts reads it from ../../fonts relative to dist/services.
COPY services/paygate/fonts/ ./services/paygate/fonts/
COPY --from=builder /app/packages/widgets/dist/saas-stack-widgets.js ./widgets/saas-stack-widgets.js
# The stack's default mail templates. Shipped in the image and read at send
# time, so mounting a directory over /app/mail-templates changes any wording
# without rebuilding anything. MAIL_TEMPLATE_DIR points somewhere else if you
# would rather mount elsewhere.
COPY mail-templates/ ./mail-templates/
USER appuser
EXPOSE 3001
CMD ["node", "services/paygate/dist/index.js"]
