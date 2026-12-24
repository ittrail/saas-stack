---
title: Development
nav_order: 19
---

# Development

## Layout

| Path | Contents |
|---|---|
| `services/platform-api/` | App declarations, API keys, GDPR orchestration and licence signing |
| `services/auth-gateway/` | OIDC proxy, consent, user routes, realm policy and Keycloak adapter |
| `services/paygate/` | Subscriptions, credits, checkout, entitlements, licences and mail |
| `admin-portal/` | Operator and customer web pages |
| `packages/shared/` | Configuration, provider contracts, consent, mail and shared utilities |
| `packages/db/` | Drizzle schemas and database types |
| `packages/oidc/` | Node.js OIDC client and convergent registrar |
| `packages/widgets/` | Framework-independent billing Web Components |
| `sdk/go`, `sdk/python`, `sdk/dotnet` | Client SDKs and their tests |
| `deploy/` | `compose.yaml` and `env.example`: the stack as an installation runs it |
| `database/` | `init-db.sql` and the migrations, shipped in the auth-gateway image |
| `keycloak/themes/saas-stack/` | The login, account and email theme, shipped in the auth-gateway image |
| `docker_compose_pkg_dev/` | The development stack: `deploy/compose.yaml` plus a build overlay, a mail sink and a demo app |
| `scripts/` | End-to-end suites, probes and documentation checks |
| `docs/` | This public GitHub Pages documentation |

## Requirements

- Node.js 24.22.1+ and npm
- Docker with Compose 2.24.6+ for the real services and integration suites
- Go 1.25.13+, Python 3.10+ and .NET 9 for the corresponding SDKs
- Playwright Chromium for browser suites: `npx playwright install chromium`

Install the Node workspace dependencies once:

```sh
npm ci
```

## Local stack

Follow [Installation](install.md#on-a-laptop-without-tls). In short:

```sh
cd docker_compose_pkg_dev
cp .env.example .env
# Set localtest.me, real local secrets and sandbox billing keys.
docker compose -f docker-compose.yml -f compose.build.yaml -f docker-compose.local-http.yml up -d --build
```

`docker-compose.yml` includes `deploy/compose.yaml`, the stack exactly as an installation
runs it, and adds MailHog and the demo app; `compose.gate.yaml`, merged onto the included
file, gives the demo app a site in the gate for a server with TLS
(`scripts/check-dev-gate.sh`). `compose.build.yaml` builds the four images from
the checkout (`saas-stack-dev/<service>:local`) and mounts the Keycloak theme straight from
`keycloak/themes/saas-stack/`, so a theme edit needs only a Keycloak restart. The
migrations and `init-db.sql` reach Postgres through the auth-gateway image, so a new
migration needs that image rebuilt.

Rebuild one service after a source change:

```sh
docker compose -f docker-compose.yml -f compose.build.yaml -f docker-compose.local-http.yml up -d --build paygate
```

To run a release or release candidate instead of the checkout, put that release's
`compose.yaml` asset in place of `deploy/compose.yaml` in a checkout of its tag, and run the
same command without `compose.build.yaml` and without `--build`.

Use only test/sandbox provider credentials. Never point a probe or fixture-cleanup script at
a production stack.

## Unit and static checks

From the repository root:

```sh
npm run lint
npm run typecheck
npm run test:unit
npm run build --workspace=packages/widgets

(cd sdk/go && go test ./...)
(cd sdk/python && pip install -e '.[dev]' && python -m pytest)
(cd sdk/dotnet && dotnet test SaasStack.sln)
```

`test:unit` builds the shared packages first and runs the suites that need no running
stack, including the admin portal tests, which need the portal's own packages: run `npm ci`
in `admin-portal` once. The Compose CI job parses all deployment files
with their example environment; the release dry run builds the four images, starts each
one and pushes them to a registry on the CI runner, as a release would.

PayGate's tests of its own SQL (orders of events, locks, migrations) run where
`PAYGATE_TEST_DATABASE_URL` names a PostgreSQL server they may create databases on, as the
CI job does, and are skipped without it:

```sh
docker run --rm -d -p 5432:5432 -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17-alpine
PAYGATE_TEST_DATABASE_URL=postgres://postgres@localhost:5432/postgres npm run test:unit
```

## End-to-end suites

These are integration proofs, not unit tests. They need a running development stack; some
need real Stripe **test** keys and several drive Chromium. Run the suites relevant to your
change and review each script's fixture cleanup before running it against a shared stack.

| Command | Main coverage |
|---|---|
| `npm run test:app-lifecycle` | Registration, convergence, deletion and revival |
| `npm run test:consent` / `test:terms` | Versioned consent and real browser acceptance |
| `npm run test:account` / `test:plan-page` | Account console, hub and hosted plan page |
| `npm run test:branding` | Which logo the login page shows: the neutral mark, `BRAND_LOGO_URL` or an app's own |
| `npm run test:checkout` / `test:plan-change` | Stripe test checkout and subscription changes |
| `npm run test:mail` | Transactional templates against MailHog and Postgres |
| `npm run test:admin-users` / `test:settings` | Directory, suspension and realm sign-in policy |
| `npm run test:compliance` | GDPR erasure and provider-side cleanup |
| `npm run test:mcp-oauth` | MCP discovery, authorization and consent, with a client that registers and with the vendors' own client metadata documents |

The suites run against a fresh development stack. They sign in and buy on the demo app
(`test-app`). A suite that needs a second app (`account`, `admin-users`, `plan-page`,
`mcp-oauth`) registers one for the run and removes it afterwards; `checkout` declares a
licence for the plan it buys on the demo app and puts the app's licensing block back. To run
them against apps you already have, set `ACCOUNT_STRANGER_APP`, `ADMIN_USERS_APP_B`,
`PLAN_PAGE_STRANGER_APP`, `MCP_APP_ID` or `CHECKOUT_APP_ID`; each script's header lists its
variables.

`mcp-oauth` reads the metadata documents on the stack's list (Claude, ChatGPT, VS Code and
others) from their vendors, and so does the stack's Keycloak. Without internet access, run it with
`EXPECT_CIMD=skip`; on a stack with `MCP_CIMD_ENABLED=false`, with `EXPECT_CIMD=off`.

The Stripe suites pay on Stripe's hosted page in Chromium itself
(`npx playwright install chromium` installs it): Playwright's headless shell does not render
Stripe's payment form. When Stripe changes that page, run the suite with
`STRIPE_DEBUG_DIR=<folder>` to get a screenshot and the form fields of every frame there.

The licence-binding suite runs inside PayGate and needs no Node on the host:
`STACK_DIR=<checkout> INSTALL_DIR=<installation folder> bash scripts/license-binding-dev-e2e/run-on-dev.sh`.
`INSTALL_DIR` is the folder with the stack's compose file and `.env`, either a release's
`compose.yaml` or the development stack (the default, `docker_compose_pkg_dev` in the
checkout). It adds two throwaway subscriptions and removes them again; never point it at a
production installation.

Additional probes are documented in their source files. The gateway rate-limits user
creation, so running many browser suites consecutively against one realm can produce `429`;
this is not a reason to disable rate limits on a shared deployment.

## Documentation

GitHub Pages builds `docs/` with Jekyll and the pinned `just-the-docs` remote theme. Each
page has YAML front matter with a title and navigation order. Relative links should work
both in the repository and on the generated site.

```sh
npm run docs:check
```

The check validates front matter, local links and images, the screenshot inventory and
common accidental references to internal agent notes and design chronicles.

The Pages workflow builds and deploys the site for changes to `docs/` on `main`. The public
address is <https://ittrail.github.io/saas-stack/>. In the GitHub repository settings,
select **GitHub Actions** as the Pages source.

### Screenshots

`docs/assets/screenshots/` contains browser captures with synthetic data only. The capture
script creates a temporary app and user in a development stack, takes the documented pages,
and removes its fixtures. It never captures an existing user's page.

```sh
npx playwright install chromium
npm run docs:screenshots
```

The script reads the local development configuration without printing credentials. Set
`DOCS_SCREENSHOTS=0` to perform fixture setup checks without replacing existing images when
working on the script. `scripts/screenshots.txt` is the inventory expected by the docs
check; update it when adding a documented image.

Do not copy pictures from a production or shared customer environment. Check the final
image, including the browser viewport, alt text and any data loaded asynchronously, before
adding it.

## Changes and pull requests

Keep behavior, tests and public documentation together. Registration and API changes must
preserve the strict schema and convergence rules. Database changes require an idempotent
migration and appropriate service-role grants; editing only `init-db.sql` does not upgrade
an existing deployment.

Use lowercase conventional commit prefixes such as `feat:`, `fix:`, `docs:`, `test:` and
`chore:`. Do not commit `.env` files, real provider objects, account exports, customer data,
screenshots of live systems or local agent configuration.

See [Contributing](https://github.com/ittrail/saas-stack/blob/main/CONTRIBUTING.md) and the
[security policy](https://github.com/ittrail/saas-stack/blob/main/SECURITY.md).
