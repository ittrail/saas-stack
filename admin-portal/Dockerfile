# Build context is the REPO ROOT (see docker_compose_pkg_dev/compose.build.yaml),
# not this directory, because the portal now consumes `@saas-stack/oidc` from
# packages/. The services already build this way.

# ── The shared sign-in package ──
# It has no runtime dependencies at all — only `node:crypto` and `fetch` — so
# this stage installs a compiler and nothing else.
FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS oidc
WORKDIR /repo
COPY tsconfig.json ./
COPY packages/oidc/package.json packages/oidc/tsconfig.json ./packages/oidc/
COPY packages/oidc/src ./packages/oidc/src
RUN npm install --no-save --no-audit --no-fund typescript@^5.9.0 @types/node@^24.0.0 \
 && npx tsc --project packages/oidc/tsconfig.json

FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
COPY admin-portal/package.json admin-portal/package-lock.json ./
# `ci`, not `install`: the lockfile is the resolved dependency set the image
# ships with, and a lockfile that disagrees with package.json fails the build
# rather than silently drifting.
RUN npm ci --omit=dev --no-audit --no-fund
# Dropped in as a resolved dependency. The portal is plain CommonJS and is not
# an npm workspace, so there is nothing to link — `require('@saas-stack/oidc')`
# finds this, and the package's `exports` points at dist/.
COPY --from=oidc /repo/packages/oidc/package.json ./node_modules/@saas-stack/oidc/package.json
COPY --from=oidc /repo/packages/oidc/dist ./node_modules/@saas-stack/oidc/dist
# All of them: server.js requires config, state, util, api, auth, oidc, views
# and bootstrap, and copying only the entrypoint fails at require time rather
# than at build time.
COPY admin-portal/*.js ./
# The shipped legal templates (terms, privacy notice, imprint; en + de). Read
# by legal.js when LEGAL_DIR holds no operator-written document of that name.
COPY admin-portal/legal ./legal
USER node
EXPOSE 3020
CMD ["node", "server.js"]
