# IT-Trail SaaS Stack

Self-hosted identity, billing, credits and offline licences for a family of SaaS apps.
Applications integrate OIDC and a small REST API; the stack operates Keycloak, Stripe or
Paddle, the customer pages and transactional mail for them.

**Documentation:** <https://ittrail.github.io/saas-stack/> ·
[Installation](docs/install.md) · [App onboarding](docs/onboarding.md) ·
[Configuration](docs/configuration.md) · [Security](docs/security.md)

## What it looks like

<p>
  <a href="docs/assets/screenshots/01-sign-in-en-1280.png"><img src="docs/assets/screenshots/01-sign-in-en-1280.png" alt="A themed application sign-in page with synthetic demo branding" width="49%"></a>
  <a href="docs/assets/screenshots/02-app-hub-en-1280.png"><img src="docs/assets/screenshots/02-app-hub-en-1280-top.png" alt="The application hub for a synthetic demo user" width="49%"></a>
</p>
<p>
  <a href="docs/assets/screenshots/03-plan-en-1280.png"><img src="docs/assets/screenshots/03-plan-en-1280-top.png" alt="The hosted plan page with a synthetic plan catalogue and demo credit balance" width="98%"></a>
</p>

Every screenshot shows synthetic test data, never a production account or customer. Each
preview opens the full page.

## What it provides

| Area | Included |
|---|---|
| **Identity** | Keycloak, shared-realm SSO, per-app OIDC clients and branding, social login, account console, MFA and sign-in policy |
| **Consent** | Versioned platform and app documents inside the sign-in flow, with exportable acceptance records |
| **Billing** | Subscriptions, plan changes, one-time purchases, credit packs and entitlement resolution through Stripe or Paddle |
| **Customer pages** | Hosted app hub, plan management, order and cancellation pages, invoices, data export and account deletion |
| **Offline licences** | Ed25519 root and per-app signing keys, entitlement limits, installation binding and controlled transfers |
| **Mail** | Localized transactional templates, per-app overrides and per-app SMTP relays |
| **Integrations** | Web Components, a Node.js OIDC client and SDKs for Go, Python and .NET |
| **MCP** | Protected-resource discovery, scoped authorization, consent enforcement, client metadata documents and optional dynamic client registration |
| **Operations** | Operator portal, cross-app user directory, subscription and transaction views, GDPR webhooks and user suspension |

The application declares its own redirect URIs, plans, credit types, consent documents,
mail, licence entitlements and MCP scopes. Registration is convergent: the same declaration
can run on every boot. Realm-wide policy and provider credentials remain operator settings.

## Architecture

```text
Your application
  |
  |-- OIDC discovery and code exchange --> Auth Gateway --> Keycloak
  |-- billing and credit API ----------> PayGate -------> Stripe or Paddle
  |-- registration --------------------> Platform API ----> Auth Gateway + PayGate
  |
  `-- optional embedded widgets ------> PayGate public API

Admin Portal ----> hosted sign-in, app hub, account, order and plan pages
Postgres --------> platform, auth and billing data, with separate service roles
Valkey ---------> cache, rate limits and internal events
Caddy + Traefik -> TLS termination, routing and network isolation
```

Only the edge proxy is public. Postgres and Valkey stay on an internal network. The
services use dedicated database roles, and runtime access to Keycloak uses a service
account rather than the bootstrap administrator.

## Install a release

A server runs a release, not a checkout: a folder with the release's `compose.yaml`, which
names the four images by digest, and an `.env` written from its `env.example`.

```sh
TAG=v1.3.1
curl -fLO "https://github.com/ittrail/saas-stack/releases/download/$TAG/compose.yaml"
curl -fLO "https://github.com/ittrail/saas-stack/releases/download/$TAG/env.example"
cp env.example .env && chmod 600 .env    # then edit it, see below
docker compose up -d
```

In `.env`, set `BASE_DOMAIN`, replace every `CHANGE_ME`, give `ACME_EMAIL` an address for
Let's Encrypt (or empty `COMPOSE_PROFILES` behind a proxy of your own), and comment out the
lines of the payment provider you do not use. The
[installation guide](docs/install.md) covers DNS, the TLS gate, the settings, the first
operator account and the go-live checks; [Upgrading](docs/upgrading.md) covers moving to the next release. The
[changelog](CHANGELOG.md) lists what each release changed.

## Quick start on a laptop

Requirements: Docker with Compose 2.24.6 or newer, a Stripe test account or Paddle sandbox
account, and a local DNS name. The example uses `saas.localtest.me`, which resolves to localhost.

```sh
git clone https://github.com/ittrail/saas-stack.git
cd saas-stack/docker_compose_pkg_dev
cp .env.example .env
chmod 600 .env
```

In `.env`:

1. Set `BASE_DOMAIN=saas.localtest.me`.
2. Replace every `CHANGE_ME` value with your own non-production secrets and branding.
3. Select `BILLING_PROVIDER=stripe` or `paddle` and enter the matching **test/sandbox**
   credentials. The services refuse placeholder credentials.
4. Configure the platform terms URL and version before testing the complete consent flow.

Then build and start the local HTTP variant:

```sh
docker compose -f docker-compose.yml -f compose.build.yaml -f docker-compose.local-http.yml up -d --build
```

Open <http://auth.saas.localtest.me:8080>. The local overlay is deliberately HTTP-only and
must not be exposed to a network. The demo app needs working sandbox billing credentials;
the other services can be started without it.

The development stack is `deploy/compose.yaml`, the file a release ships, plus a build
overlay; [Development](docs/development.md) describes it.

## Integrate an app

The minimal declaration creates the app's OIDC client. The first call uses the operator's
platform key; it returns an app-scoped key for subsequent registrations.

```sh
curl -X POST https://platform.saas-stack.example.com/api/v1/apps \
  -H "Authorization: Bearer $PLATFORM_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "app_id": "demo-app",
    "display_name": "Demo App",
    "auth": {
      "redirectUris": ["https://demo-app.example.com/auth/callback"]
    }
  }'
```

Prefer reserving the app in the operator portal: **Add app** returns an app-scoped key
without giving the platform key to the application at all. Save the returned `apiKey`
when it is shown, and keep the OIDC client secret returned by registration in the app's
secret store.

Point OIDC discovery at the gateway, not directly at Keycloak:

```text
https://auth-gw.saas-stack.example.com/api/v1/demo-app/.well-known/openid-configuration
```

Send the authorization-code exchange to the gateway as well. That path enforces app
membership and the consent gate while tokens remain signed by the realm.

Continue with [App onboarding](docs/onboarding.md), the [SDK guides](docs/sdks.md), or the
package documentation for [Node.js](packages/oidc/README.md), [Go](sdk/go/README.md),
[Python](sdk/python/README.md) and [.NET](sdk/dotnet/README.md).

## Repository map

| Path | Contents |
|---|---|
| `services/` | `platform-api`, `auth-gateway` and `paygate` |
| `admin-portal/` | Operator and customer web pages |
| `packages/` | Shared TypeScript code, database schemas, OIDC client and widgets |
| `sdk/` | Go, Python and .NET SDKs |
| `deploy/` | `compose.yaml` and `env.example`: the stack as an installation runs it |
| `database/` | `init-db.sql` and the migrations, shipped in the auth-gateway image |
| `keycloak/` | The login, account and email theme, shipped in the auth-gateway image |
| `docker_compose_pkg_dev/` | The development stack: `deploy/compose.yaml` plus a build overlay |
| `docker_compose_mail_test/` | The throwaway stack the mail end-to-end test runs against |
| `test-app/` | The demo app the development stack starts |
| `mail-templates/` | Built-in transactional mail in English, German, French and Spanish |
| `scripts/` | Integration and end-to-end checks |
| `docs/` | Public documentation, built by GitHub Pages |

## Development and support

[Contributing](CONTRIBUTING.md) · [Development and tests](docs/development.md) ·
[Reporting a vulnerability](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

Built by [IT-Trail GmbH](https://www.ittrail.at), Austria.

## Licence

[MIT](LICENSE). Keycloak's templates in the theme and the Source Sans 3 font keep
their own licences: [third-party notices](THIRD-PARTY-NOTICES.md).
