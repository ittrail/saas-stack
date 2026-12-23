# Build context is the REPO ROOT (see docker_compose_pkg_dev/docker-compose.yml),
# not this directory: the demo app consumes `@saas-stack/oidc` from packages/.

FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS oidc
WORKDIR /repo
COPY tsconfig.json ./
COPY packages/oidc/package.json packages/oidc/tsconfig.json ./packages/oidc/
COPY packages/oidc/src ./packages/oidc/src
RUN npm install --no-save --no-audit --no-fund typescript@^5.9.0 @types/node@^24.0.0 \
 && npx tsc --project packages/oidc/tsconfig.json

FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
COPY test-app/package.json test-app/package-lock.json ./
# `ci`, not `install`: the lockfile is the resolved dependency set the image
# ships with, and a lockfile that disagrees with package.json fails the build
# rather than silently drifting.
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=oidc /repo/packages/oidc/package.json ./node_modules/@saas-stack/oidc/package.json
COPY --from=oidc /repo/packages/oidc/dist ./node_modules/@saas-stack/oidc/dist
COPY test-app/server.js ./
USER node
EXPOSE 3010
CMD ["node", "server.js"]
