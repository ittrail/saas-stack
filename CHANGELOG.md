# Changelog

Every release has a section here. A section names what changed, every new required
setting, whether the release brings a database migration, and the Keycloak it pins. The
images of a release are published under its tag only; the release notes list them with
their digests, and the release's `compose.yaml` names them by those digests.

## 1.2.2

A security release. Update every installation at once: the Node.js flaw below is being
exploited, and how to exploit Keycloak's is public.

- **Keycloak 26.8.4** (was 26.8.2). Before 26.8.3, somebody with an account at an identity
  provider the realm offers could take over another person's account (CVE-2026-127227). Keycloak
  26.8.3 and 26.8.4 fix this and a number of other vulnerabilities. The update does not undo what
  happened before it: look for links between accounts and identity providers that nobody can explain
  (table `federated_identity` in Keycloak's database).
- **Node.js 24.24.0** (was 24.20) in all four images. Before 24.22.1, the Brotli decoder could
  write outside its memory (CVE-2026-111497), and a visitor could reach it without signing in. The
  two security releases after it are in as well.
- **Caddy 2.11.9** (was 2.11.4) at the gate, for flaws in its HTTP/2 server that let anybody
  stop it (CVE-2026-78659, CVE-2026-97032, CVE-2026-78669).
- **Compressed request bodies are refused with `415`**, at the gate and in the admin portal.
  Nothing on the stack reads one. If TLS ends at a proxy of your own, let it refuse requests with a
  `Content-Encoding` header too.
- **The portal's error pages no longer show where in the code an error happened.** It runs with
  `NODE_ENV: production` now. Its log then names the `MemoryStore` of its sessions as not meant for
  production, once at each start: that is known and changes nothing.
- **The GDPR, suspension and entitlement webhooks and the documents an app declares by URL no
  longer decode the answer.** The stack asks for them with `Accept-Encoding: identity`, and a
  compressed answer is an error that says so. A server that honours `Accept-Encoding` needs no
  change.
- **ChatGPT can still register as an MCP client.** Keycloak now checks every URL a registration
  names, the logo included, so `persistent.oaistatic.com` is on the list of trusted hosts. The
  auth-gateway adds the hosts of a release, and those in `MCP_DCR_TRUSTED_HOSTS`, to the realm when
  it starts; before, that waited until an app registered again. Any other MCP client needs its
  logo, terms and key URLs on a trusted host as well. If the auth-gateway logs
  `Could not add the hosts a registered MCP client may name at startup`, Keycloak was not ready in
  time: run `docker compose restart auth-gateway` once it is.

What can be noticed of the new versions:

- Keycloak sends a person at most one password-reset mail every 30 seconds.
- Keycloak refuses an e-mail address whose domain has letters outside ASCII. The same address with
  the domain in its `xn--` form is accepted.
- For an OpenID Connect identity provider with "Trust Email" on, `email_verified: false` in its ID
  token now counts: the address is not taken as verified.
- Keycloak checks all protocol mappers of a client whenever it is saved. If you added one by hand
  and it is invalid, the client cannot be saved until the mapper is corrected or removed, and
  registering its app again fails.
- Caddy refuses request headers of more than 16 KB.

If `KEYCLOAK_IMAGE` is set in your `.env` for an earlier security release, remove the line. While
Keycloak starts, sign-ins are not possible for about a minute.

No new settings and no database migration of the stack's own. Keycloak 26.8.4 migrates its database
on its first start, and that is one-way: dump the databases first (docs/upgrading.md).

## 1.2.1

A security release. Update every installation.

- **An app can no longer change a user's e-mail address.** `PATCH /public/v1/me` takes an
  access token of any client in the shared realm, and it used to change the address too. The
  address is the login name of every app on the stack: an app holding a user's token could
  point the account at a mailbox of its own, ask for a password reset there and take over the
  identity. A different `email` is now refused with `403 EMAIL_CHANGE_NOT_ALLOWED`, whose
  `details.accountConsoleUrl` names the account console, where Keycloak confirms a new address
  before it takes effect. The current address is accepted and ignored, so forms that send the
  whole profile keep working; names change as before. The `saas-account` widget shows the
  address without an input.
- **App tokens no longer open Keycloak's Account REST API.** With Keycloak's default full role
  scope, every app's token carried the `account` client's `manage-account` role, so any app on
  the stack could list and end a user's sessions, remove their second factor, unlink an
  identity provider or withdraw their consent to other apps. The auth-gateway now narrows every
  app client's role scope to the realm roles and the client's own roles: on every start, on
  every client it creates, and before the first sign-in through a client written later. Tokens
  keep `realm_access.roles` (the SDKs read it) except the `default-roles-<realm>` composite,
  and lose other clients' entries in `resource_access` and the `account` audience. Existing
  sessions, refresh and offline tokens keep working. Narrowed clients carry the attribute
  `stack.role.scope=realm-roles`; a realm role created later reaches their tokens after the
  next start of the auth-gateway. Clients that were narrow already (an MCP CLI client, a
  dynamically registered one) are left as they are.
- **The shared realm's `admin-cli` no longer takes a password.** Keycloak creates this public
  client with the password grant on, so anyone who knew a user's password got a token without
  a login page, past the consent gate. The auth-gateway turns the grant off on every start;
  `admin-cli` in `master` is unchanged.
- **The app checkout always uses the caller's own payment customer.** `POST
  /api/v1/:appId/checkout` passed a `customer_id` from the request body to the payment
  provider, so a checkout could be opened against another person's customer. The field is now
  ignored and the customer looked up from the user's subscription, as the browser checkout and
  the billing portal already did.

No new settings, no database migration. Keycloak 26.8.2, as in 1.2.0.

## 1.2.0

The first public version.

The stack gives a family of SaaS applications one sign-in, one billing account and one set
of customer pages. Applications integrate OpenID Connect and a small REST API, and declare
their own redirect URIs, plans, credit types, consent documents, mail, licence entitlements
and MCP scopes; the same declaration can run on every boot. The stack operates Keycloak,
Stripe or Paddle, the hosted sign-in, app hub, order, plan and cancellation pages, invoices,
data export and account deletion, versioned consent with exportable acceptance records,
credit packs, Ed25519-signed offline licences bound to an installation, localized
transactional mail with per-app overrides and relays, MCP authorization, and an operator
portal with a cross-app user directory, GDPR webhooks and user suspension. The pages are in
English, German, French and Spanish.

It consists of four images, `auth-gateway`, `paygate`, `platform-api` and `admin-portal`.
All four carry the version 1.2.0 and are used together. The auth-gateway image also carries
the Keycloak theme, `init-db.sql` and the database migrations; a one-shot service,
`stack-files`, hands them to Keycloak and Postgres on every start, so an update brings them
along.

An installation is made from the two files attached to the release, `compose.yaml` and
`env.example`: copy `env.example` to `.env`, fill it in, and run `docker compose up -d`. It
needs Docker Compose 2.24.4 or newer. The TLS edge (Caddy) runs with
`COMPOSE_PROFILES=gate` and needs `ACME_EMAIL`; without the profile, the stack sits behind a
proxy of your own.

New optional settings:

- `BRAND_LOGO_URL`: the logo on the sign-in pages and in the account console when an app
  brings none of its own. Without it, a neutral mark is shown.
- `KEYCLOAK_IMAGE`: runs another Keycloak image than the one pinned, for example to take a
  Keycloak security release before the stack's next release. Remove it again with the
  release that pins that version or a newer one.

Fixed, for installations that ran an earlier, unpublished version:

- The first sign-in to the admin portal of a new installation was refused by Keycloak
  ("Invalid parameter: redirect_uri") until the auth-gateway restarted. The gateway now
  makes sure an app's client accepts the consent gate's return address before the first
  login that needs it.
- Postgres reported healthy while its first-start initialisation was still running, so
  `db-migrate` could meet the temporary init server and fail. The healthcheck now asks over
  TCP, which that server does not accept.
- The SDKs (Node, Go, Python, .NET) refused an override for the mail templates
  `license.bound_elsewhere`, `license.released` and `subscription.changed` before sending
  the declaration, although the stack accepts them. Each SDK's tests now compare its list
  with the stack's.
- With PayGate on Paddle, `ENVIRONMENT=production` and no `PADDLE_ENVIRONMENT`, the admin
  portal loaded Paddle's sandbox script while PayGate created live transactions. Both now
  take `PADDLE_ENVIRONMENT`, falling back to `ENVIRONMENT`.
- The .NET SDK named its sign-in scheme "IT-Trail SaaS Stack"; login pickers now show
  "SaaS Stack".
- Behind the TLS gate, the browser refused Paddle's checkout on the plan page: the gate's
  Content-Security-Policy allowed neither Paddle.js and its stylesheet nor the checkout
  frame. It now allows Paddle's CDN, the frame from `buy.paddle.com` and, in production,
  the script of Paddle Retain. Stripe's checkout, a redirect, was not affected.

Database: the migrations 001 to 006, all idempotent; a new installation runs them on its
first start.

Pinned: Keycloak 26.8.2, Postgres 17.11, Valkey 9.1.2, Traefik 3.7.13 and Caddy 2.11.4,
each by digest. Tested on `linux/amd64`; the `linux/arm64` images are built and started,
not tested.
