# Changelog

Every release has a section here. A section names what changed, every new required
setting, whether the release brings a database migration, and the Keycloak it pins. The
images of a release are published under its tag only; the release notes list them with
their digests, and the release's `compose.yaml` names them by those digests.

## 1.3.1

A small release for the admin portal.

- **Another mail server needs its password.** On *Settings*, a blank password field keeps the
  stored password only while server, port, encryption and user stay as they are. When one of them
  changes, the portal asks for the password again and saves nothing until it has it. It also saves
  nothing when the stored settings cannot be read.

No new settings, no database migration, and the same Keycloak 26.8.4. The containers are replaced
as in every update, so sign-ins pause for about a minute. To go back to 1.3.0, put its
`compose.yaml` back.

## 1.3.0

A security release for every part of the stack, and MCP clients can sign in without registering.
Four database migrations. **Update all four images in one step**, and read "Before the update"
first: some customers and apps notice this release.

**Fixed: apps, accounts and sign-in**

- **An app can no longer reach beyond itself.** It holds only the MCP scopes it declared, and a
  scope name or resource URL belongs to one app. An app key can no longer change the realm's rules
  for MCP clients, or create an account with a password, as verified or as disabled.
- **The consent gate covers sign-ins that start at Keycloak.** Traefik sends an app's sign-in that
  goes straight to Keycloak's authorization endpoint through the gate, with everything it asked for.
  Apps that use the gateway's discovery document notice nothing. A silent check (`prompt=none`) in a
  frame gets `login_required`, and a request object the gate cannot read is refused
  ([docs/authentication.md](docs/authentication.md#enforcement-and-failure-behavior)).
- **A new account at a multi-tenant Microsoft provider confirms its address by mail.** Accounts that
  exist stay as they are.
- **A suspension holds.** It reaches every app that declared a `suspendUserUrl`, and no change to the
  account at the same moment undoes it. The reason goes only to apps the person uses.
- **An erasure asks every app and all billing records.** Apps that did not confirm are remembered:
  `GET /api/v1/erasures/open` lists them, and the same delete order asks them again. Keycloak's own
  "Delete account" button is gone; `/account/delete` of the portal is the way.
- **The device flow is off** unless an app declares it (`cliClient.deviceFlow`).
- Mails an app key can have sent to a person are limited, answers of an app's webhooks have a size
  limit, and the log no longer holds the values of a failed query.

**Fixed: payments**

- **A plan is unlocked only by what was paid for.** `paused`, `unpaid` and `incomplete`
  subscriptions unlock nothing. Changing the plan answers `409` while a subscription is paused or past
  due, and `402` when the payment is refused.
- **A full refund or a chargeback of any invoice of the running subscription ends the plan.** To give
  money back and keep the plan, refund a part. If the subscription cannot be ended at the provider, the
  event is answered with `500` and applied with its next delivery.
- **Credits are granted once per paid period and per purchase**, also when events arrive twice, together
  or out of order, and an idempotency key counts for one customer of one app.
- An app key can no longer set the provider's product and price ids, and a public checkout returns only to
  an origin the app declared.
- An app's own mail server is reached at a public address only. `APP_SMTP_ALLOW_PRIVATE=true` allows
  servers in the stack's own network, for every app. A new host, port or user needs the password again.
- PayGate counts calls with an app key per app, 600 a minute, and no longer all of them by address.

**Fixed: admin portal**

- It shows what apps and people send as text everywhere, accepts forms only from its own pages, and
  starts a new session at each sign-in. Whoever loses the operator role loses the portal within a
  minute. App stylesheets load nothing.
- Its limit is 300 requests a minute per visitor, so one visitor cannot use up the budget of all others.
- Deleting a suspended account takes a confirmation of its own, and the page names the apps that have not
  confirmed a deletion.
- A cancellation arrives also while a service it does not need is down.
- The proxies of the stack no longer write the query of a request to their logs. The mail sink of the
  development stack listens on its own machine only.

**New and changed**

- **MCP clients can sign in by their Client ID Metadata Document** instead of registering: Claude,
  Claude Code, ChatGPT, Codex, Visual Studio Code, Zed and OpenCode. `MCP_CIMD_CLIENT_IDS` adds others;
  one that is not listed is refused. Clients that registered go on, and so does registration.
  **`MCP_CIMD_ENABLED=false` switches it off**, in the gateway and in Keycloak, where the feature is still
  experimental ([docs/mcp.md](docs/mcp.md#client-id-metadata-documents)).
- **The gateway starts before Keycloak and waits for it.** It sets the realm up as soon as Keycloak
  answers, however long the first start takes; before, a slow first start needed a restart of the gateway by hand.
- An app's token requests at the gateway have a budget of their own, 600 a minute per address, so the
  refreshes of all its people no longer compete with its other calls.
- A compressed answer to a deletion or suspension webhook no longer counts as an error: the status alone
  confirms. An export still has to be uncompressed, and at most 10 MB.
- `/public/v1/me` answers without `attributes`. The consent status has a new field `admitted`, and
  `complete` is `false` for a newcomer to an app that takes nobody new in.

**Before the update**

1. Dump the databases ([docs/upgrading.md](docs/upgrading.md)).
2. See whom it concerns. In `paygate_db`, these customers lose the plan with the update (`past_due` keeps
   it, but cannot change it until paid):

   ```sql
   SELECT app_id, user_id, tier, status FROM subscriptions
    WHERE status IN ('paused', 'unpaid', 'incomplete', 'incomplete_expired', 'past_due');
   ```

   These gifts can be taken away by a late event of an old subscription. Grant them once more **after** the update.
   The list also names people who bought their plan once: leave those as they are.

   ```sql
   SELECT app_id, user_id, tier FROM subscriptions
    WHERE status = 'active' AND tier <> 'free' AND provider_subscription_id IS NULL AND cancelled_at IS NULL
      AND (detached_provider_subscription_id IS NOT NULL OR provider_customer_id IS NOT NULL);
   ```

   In `platform_db`, the origins an app may return to, and its own mail server, which now has to be public:

   ```sql
   SELECT app_id, domain, config->'auth'->'webOrigins' AS web_origins, config->'email'->'smtp'->>'host' AS smtp_host
     FROM apps WHERE deleted_at IS NULL;
   ```
3. A **restricted** Stripe key needs read access to Invoices, Invoice Payments, PaymentIntents and Charges.
4. If TLS ends at a proxy of your own, it has to send the visitor's address, alone, in
   `X-Forwarded-For`; otherwise all visitors share one budget. Its log should leave out queries
   ([docs/security.md](docs/security.md)).
5. If you run a compose file of your own: `admin-portal` needs `NODE_ENV: production`, Traefik the
   router `keycloak-authorize` and the gateway its second port, and Keycloak the feature `cimd`, or the
   gateway `MCP_CIMD_ENABLED=false`.

**After the update**

- `docker compose logs db-migrate` ends without an error. Only PayGate waits for the migrations; without
  them, erasures fail.
- Everybody signs in to the admin portal once.
- The first start of the gateway changes the realm and logs what it changed: MCP scopes of other apps
  leave an app's clients, Microsoft's "Trust Email" goes off, and device codes end after a second. A
  client you made by hand for the device flow needs its own "OAuth 2.0 Device Code Lifespan" in Keycloak.
- With one realm per app, the realms that exist do not get these changes; set them by hand.

**For apps that use the sign-in SDKs**

- **Breaking in Node, Go and Python:** the memory store has to be told which browser it is for
  (`store.forBrowser(id)`, `ForBrowser(id)`, `for_browser(id)`), or the app takes the signed cookie store
  (`cookieStore`, `NewCookieStore`, `CookieTransactionStore`). Stores on a session stay as they are.
- The code is redeemed and tokens are refreshed at the gateway when `discoveryUrl` is the gateway's.
- In .NET, a session asks the realm again when its access token has ended, so it ends with the realm's
  session, after 10 hours at the latest (`SessionLifetime`). `RefreshSession = false` turns that off.
- `returnTo` comes back as a path of the app or as `/`. A callback without a sign-in under way is
  `invalid_state`.

Apps that do not update their SDK go on working. What each has to do is in
[docs/sdks.md](docs/sdks.md).

Migrations 007 to 009 (`paygate_db`) and 010 (`platform_db`) run by themselves. **Keycloak 26.8.4**, as in
1.2.2, now with its feature `cimd`. New settings, none of them required: `MCP_CIMD_ENABLED`,
`MCP_CIMD_CLIENT_IDS`, `APP_SMTP_ALLOW_PRIVATE`. Going back to 1.2.2 needs a step of its own first
([docs/upgrading.md](docs/upgrading.md#going-back)).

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
