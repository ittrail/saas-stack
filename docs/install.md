---
title: Installation
nav_order: 2
---

# Installation

An installation of the stack is a folder with two files from a
[release](https://github.com/ittrail/saas-stack/releases): `compose.yaml`, which names every
image by its digest, and `.env`, which you write from the release's `env.example`. Nothing
is built and no source checkout is needed.

| Setup | Files | Edge |
|---|---|---|
| Production | the release's `compose.yaml` and `.env` | Caddy (`COMPOSE_PROFILES=gate`) with public DNS and TLS, or a proxy of your own |
| Sandbox on a server | the same, with sandbox settings | the same |
| Development from source | `docker_compose_pkg_dev/` in a checkout ([Run from source](#run-from-source)) | Caddy, or plain HTTP on port 8080 on a laptop |

Sandbox and production are separate installations. They must not share a database, a
Keycloak realm, licence roots, webhook secrets or payment-provider objects. Stripe test and
live modes, and Paddle sandbox and live, are different environments even when they use the
same provider account.

## Requirements

- Linux with Docker Engine 24+ and **Docker Compose 2.24.4+**; 4 CPU cores and 8 GB RAM
  are a useful starting point. Images are published for `linux/amd64` and `linux/arm64`.
- A public IP, a domain and control of its DNS.
- A Stripe account or an approved Paddle account. Use test/sandbox credentials for a
  sandbox and live credentials for production.
- An SMTP relay for account verification, password resets and transactional mail.

Node.js, Go, Python and .NET are needed only for source development or the corresponding
SDK tests, not for running a release.

## DNS

All stack hostnames derive from `BASE_DOMAIN`:

```text
auth.example.com                    Keycloak, operator portal and customer pages
auth-gw.saas-stack.example.com      Auth Gateway
paygate.saas-stack.example.com      PayGate
platform.saas-stack.example.com     Platform API
```

Point these names at the server. The Caddy gate requests certificates for them. There is
no separate public Keycloak admin hostname; the master realm and admin console are not
routed through the edge.

## 1. Get the release files

Pick a release on the [releases page](https://github.com/ittrail/saas-stack/releases) and
download its two files into a new folder:

```sh
mkdir saas-stack && cd saas-stack
TAG=v1.3.0
curl -fLO "https://github.com/ittrail/saas-stack/releases/download/$TAG/compose.yaml"
curl -fLO "https://github.com/ittrail/saas-stack/releases/download/$TAG/env.example"
cp env.example .env
chmod 600 .env
```

The folder's name is the Compose project's name, and it prefixes the volumes
(`saas-stack_postgres-data`). Keep it, or set `COMPOSE_PROJECT_NAME` in `.env`.

Never edit `compose.yaml`: the next update replaces it. Changes of your own go into
`compose.override.yaml` beside it, which Compose reads by itself
([Configuration](configuration.md#the-installation)).

On Windows, restrict `.env` to your own account instead of `chmod`:

```powershell
icacls .env /inheritance:r /grant:r "$env:USERNAME:F"
```

The file contains the platform master key, provider credentials and database passwords.
Keep it out of source control and container images. Generate independent random values,
for example with `openssl rand -hex 32`; never reuse the examples.

Replace every `CHANGE_ME` value. The services reject placeholders during startup rather
than run with example credentials.

## 2. Choose the essential settings

`env.example` annotates the settings most installations set; [Configuration](configuration.md)
describes the rest. Replace every `CHANGE_ME`: the services refuse to start with one left
in a setting they read. These are the settings to decide before starting:

| Setting | What to do |
|---|---|
| `BASE_DOMAIN` | Your sandbox or production base domain, without scheme or port |
| `ENVIRONMENT` / `NODE_ENV` | `sandbox` / `development` for sandbox; `production` / `production` for production |
| `COMPOSE_PROFILES` / `ACME_EMAIL` | `gate` and an address for Let's Encrypt to run the TLS edge; see [step 3](#3-choose-the-edge) |
| `KEYCLOAK_ADMIN_USER` / `KEYCLOAK_ADMIN_PASSWORD` | Bootstrap administrator, used to provision the runtime service account |
| `KEYCLOAK_SVC_CLIENT_ID` / `KEYCLOAK_SVC_CLIENT_SECRET` | Dedicated Keycloak service-account credentials |
| `POSTGRES_PASSWORD` and `*_DB_PASSWORD` | Independent passwords for the Postgres superuser and each service role |
| `REDIS_PASSWORD` | Valkey password, embedded into each service's Redis URL by Compose |
| `PLATFORM_ADMIN_KEY` | Long random master credential; keep it out of application environments |
| `BILLING_PROVIDER` | Explicitly `stripe` or `paddle`; an unset value selects Paddle |
| Provider credentials | Stripe test/live keys or Paddle sandbox/live credentials; see [Configuration](configuration.md). Comment out the other provider's lines |
| `BRAND_NAME` / `BRAND_URL` / `BRAND_LOGO_URL` | Neutral product identity shown on hosted pages; the logo replaces the theme's neutral mark ([Legal pages](legal.md)) |
| `BRAND_LEGAL_NAME`, `BRAND_ADDRESS`, `BRAND_EMAIL` | Operator identity; mandatory when `ENVIRONMENT=production` |
| `PLATFORM_TERMS_URL` and `PLATFORM_TERMS_VERSION` | Set both or the platform document is not requested by the consent gate |
| `MAIL_SMTP_*` | Relay for PayGate's transactional mail; without a host, no PayGate mail is sent |
| `KEYCLOAK_SMTP_*` | Realm-wide relay for verification and password-reset mail |
| `BOOTSTRAP_SUPER_ADMIN_EMAIL` | Your own address: the account registered with it becomes the portal's first `super-admin`; see [step 5](#5-your-operator-account) |

The folder `legal/` beside `compose.yaml` can hold reviewed imprint, privacy and terms
documents. Otherwise the portal renders the shipped generic templates from the `BRAND_*`
values. Review them for your organisation and jurisdiction before production; see
[Legal pages](legal.md).

### Licence and application secrets

Set `LICENSE_ROOT_PASSWORD` if you issue offline licences. It seals the root and per-app
private keys and cannot be recovered from a database dump. Losing it means losing the
ability to issue licences trusted by your existing application builds.

`SECRET_ENCRYPTION_PASSWORD` seals application secrets such as an app's SMTP password. It
falls back to `LICENSE_ROOT_PASSWORD`; platform-api and PayGate must see the same value.
With neither set, declaring an app SMTP password is refused.

Back these values up separately from the database. [Operations](operations.md) explains the
complete backup and restore procedure.

## 3. Choose the edge

**With the TLS gate**, which `env.example` selects: keep `COMPOSE_PROFILES=gate` and set
`ACME_EMAIL`. Caddy then owns ports 80 and 443, requests the certificates for the four
hostnames and forwards to Traefik. Without `ACME_EMAIL`, Caddy does not start.

**Behind a proxy of your own**, which already terminates TLS on the host: set
`COMPOSE_PROFILES=` empty, and publish Traefik on an address only the proxy reaches, in
`compose.override.yaml`:

```yaml
services:
  traefik:
    ports:
      - "127.0.0.1:8080:80"
```

Forward the four hostnames to that port, with the original `Host`, with
`X-Forwarded-Proto: https`, and with the visitor's address, alone, in `X-Forwarded-For`
([Without the gate](configuration.md#without-the-gate)). The rate limits and the address
kept as proof of an order go by the last public address in that header. If your proxy
passes on a list, and one of your own proxies with a public address is the last in it,
all your visitors count as one and lock each other out. In nginx, that is:

```nginx
proxy_set_header X-Forwarded-For $remote_addr;
```

If another proxy stands in front of the one that forwards to the stack, name it there, so
that its word about the visitor is taken and nobody else's. In Caddy, with the other proxy
at `192.0.2.10`:

```caddyfile
{
	servers {
		trusted_proxies static 192.0.2.10
		trusted_proxies_strict
	}
}

auth.example.com {
	reverse_proxy 127.0.0.1:8080 {
		header_up X-Forwarded-For {client_ip}
	}
}
```

Either way, datastores publish no host ports.

## 4. Start

```sh
docker compose pull
docker compose up -d
docker compose ps -a
```

On every start, the one-shot `stack-files` copies the Keycloak theme, `init-db.sql` and the
database migrations from the auth-gateway image into their volumes, and `db-migrate`
applies the migrations; both then show as exited with code 0. On the first start, Postgres
creates the three databases and their roles.

## 5. Your operator account

Open `https://auth.<BASE_DOMAIN>`, choose **Login**, then **Register**, and register with
the address in `BOOTSTRAP_SUPER_ADMIN_EMAIL`. The portal makes that account its first
`super-admin`, but only once the address is verified, so that nobody else can claim the
role by registering with it first. A new realm does not verify addresses at registration,
so mark it as verified once, from the installation's folder:

```sh
docker compose exec keycloak sh -c '
  kc=/opt/keycloak/bin/kcadm.sh
  $kc config credentials --server http://localhost:8080 --realm master \
    --user "$KC_BOOTSTRAP_ADMIN_USERNAME" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" &&
  id=$($kc get users -r saas-stack -q email="$0" -q exact=true --fields id --format csv --noquotes) &&
  $kc update "users/$id" -r saas-stack -s emailVerified=true &&
  echo "verified $0"' "operator@example.com"
```

Replace `operator@example.com` with your address. Sign out and in again: the portal opens
its admin dashboard. Every further operator gets the role from there. Under **Settings** you
also decide whether new accounts must verify their address, which needs Keycloak's SMTP.

## 6. Before taking customers

- Use separate live webhook endpoints and verify their signing secrets and API versions.
- Configure both PayGate and Keycloak SMTP, then deliver test messages.
- Set both platform-terms values and verify acceptance is recorded.
- Replace placeholder branding and review the imprint, privacy notice and terms.
- Restrict the platform master key to operator-controlled processes.
- Configure database and licence-root backups and perform a restore test.
- Check login, logout, MFA, consent, a small real payment, cancellation, export and
  account deletion in a browser.
- Confirm Keycloak's master realm and admin console are unreachable publicly.

## 7. Verify the installation

Aggregated health requires the platform master key:

```sh
curl -H "Authorization: Bearer $PLATFORM_ADMIN_KEY" \
  "https://platform.saas-stack.${BASE_DOMAIN}/api/v1/health"
```

A healthy response reports `status: "healthy"`; an unhealthy dependency produces `503`
and a top-level `status: "degraded"`. Also open the portal and every customer surface in
the languages and app themes you intend to support.

Continue with [App onboarding](onboarding.md). [Upgrading](upgrading.md) describes moving to
a new release, and [Operations](operations.md) backups and troubleshooting.

## Moving from sandbox to production

Configuration and app declarations can be reused after changing environment-specific
URLs, but accounts, consent records, subscriptions, credit balances and provider objects
do not move automatically.

1. Deploy and verify an empty production stack with live credentials.
2. Register each app against the production Platform API and store the new production app
   key and OIDC secret.
3. Add production redirect, post-logout and web origins to the declaration.
4. Update identity-provider callback URLs to the production realm.
5. Configure the live payment webhook with the events listed in
   [Configuration](configuration.md).
6. Update the application's issuer, discovery URL, service URLs and API key.
7. Distribute the production list of root public keys to applications that verify offline
   licences.
8. Run the complete sign-in and payment smoke tests before directing users to production.

Do not copy a sandbox database into production to manufacture accounts or paid
entitlements. If a real migration is required, plan it separately, including consent
evidence, provider customer mapping and licence-root custody.

## Run from source

The development stack in `docker_compose_pkg_dev/` is `deploy/compose.yaml`, the file a
release ships, plus a build overlay that builds the four images from the checkout, a mail
sink (MailHog) and a demo app (`test-app`, at `test-app.saas-stack.<BASE_DOMAIN>`).
[Development](development.md) describes working on it.

```sh
git clone https://github.com/ittrail/saas-stack.git
cd saas-stack/docker_compose_pkg_dev
cp .env.example .env
chmod 600 .env
```

### On a server with TLS

In `docker_compose_pkg_dev/.env`, set `COMPOSE_PROFILES=gate` and `ACME_EMAIL`. Point
`test-app.saas-stack.<BASE_DOMAIN>` at the server too, beside the four names under
[DNS](#dns): the gate serves the demo app there (`compose.gate.yaml`). Then build and start
the stack:

```sh
docker compose -f docker-compose.yml -f compose.build.yaml up -d --build
docker compose ps -a
```

MailHog shows every mail the stack sent, password-reset links included, to anybody who can
open it. It therefore listens on the server itself only; read it through an SSH tunnel:

```sh
ssh -N -L 8025:127.0.0.1:8025 <server>   # then open http://localhost:8025/
```

### On a laptop without TLS

Use this only on your own machine. In `docker_compose_pkg_dev/.env`, set:

```sh
BASE_DOMAIN=saas.localtest.me
ENVIRONMENT=sandbox
NODE_ENV=development
COMPOSE_PROFILES=
```

The `localtest.me` subdomain resolves to localhost without editing a hosts file. Start the
explicit overlay, not the TLS gate:

```sh
docker compose -f docker-compose.yml -f compose.build.yaml -f docker-compose.local-http.yml up -d --build
```

The main addresses are:

| URL | Surface |
|---|---|
| `http://auth.saas.localtest.me:8080/` | Portal and customer pages |
| `http://auth.saas.localtest.me:8080/realms/saas-stack/…` | Keycloak realm |
| `http://platform.saas-stack.saas.localtest.me:8080/api/v1/…` | Platform API |
| `http://paygate.saas-stack.saas.localtest.me:8080/…` | PayGate |
| `http://auth-gw.saas-stack.saas.localtest.me:8080/…` | Auth Gateway |
| `http://localhost:8025/` | MailHog in the development stack |

The overlay publishes Traefik on port 8080, permits insecure local session cookies
(`SESSION_COOKIE_INSECURE=true` for the admin portal; never set it behind TLS) and
makes browser-facing issuer and service URLs agree on plain HTTP. Do not expose this setup
to another machine.

The demo app registers priced products during startup and therefore needs working sandbox
billing credentials. Exclude it if you only work on the other services.
