---
title: Security
nav_order: 18
---

# Security

This page describes the security model an operator must configure and preserve. To report a
vulnerability, use the private contact in [SECURITY.md](https://github.com/ittrail/saas-stack/blob/main/SECURITY.md),
not a public issue.

## Credentials and trust boundaries

| Credential | Intended holder | Important boundary |
|---|---|---|
| `PLATFORM_ADMIN_KEY` | Operator-controlled provisioning and administration | Master credential across apps; never ship it in an app image or browser |
| App `ssk_…` key | One application's backend | Scoped to that app and its declared permissions; `register` can converge only that app |
| OIDC client secret | One application's backend | Returned by registration; store it as a secret, not in source or a frontend bundle |
| Keycloak service-account secret | Stack services | Runtime realm administration; the bootstrap admin is for provisioning |
| Stripe/Paddle secret key | PayGate | Payment-provider access; use restricted keys where practical |
| Webhook signing secrets | Receiving service | Authenticate provider and app webhook payloads independently |
| `LICENSE_ROOT_PASSWORD` | Operator secret store and licensing services | Seals offline-signing roots; loss is not recoverable from a database backup |
| `SECRET_ENCRYPTION_PASSWORD` | platform-api and PayGate | Opens sealed app secrets; both services need the same value |
| Database and Valkey passwords | Their owning services | Use independent values and the supplied least-privilege roles |

Reserve an app in the portal when possible. The resulting pending-app key lets the app make
its first registration without ever receiving the platform master key.

## Network and public routes

Only Caddy/Traefik should be reachable publicly. Postgres, Valkey, the Docker socket proxy
and internal service ports are not intended for host publication. Keep the supplied
internal data network and read-only socket proxy configuration.

The Keycloak master realm and admin console are deliberately not routed. Use the portal for
routine administration. If direct Keycloak administration is necessary, use a controlled
channel inside the private network rather than exposing `/admin` or `/realms/master`.

Production requires valid TLS. HSTS and the edge security headers are set by the supplied
Caddy configuration, which also refuses compressed request bodies (`Content-Encoding`)
with `415`: nothing on the stack reads one. Review both if you replace the edge. Do not deploy the local HTTP
overlay on a reachable host.

Traefik and Caddy log the path of a request, never its query: sign-in codes, the keys in
password-reset links and webhook tokens travel in the query. A proxy of your own in front
of the stack needs the same setting.

Traefik asks the Auth Gateway before it passes a request to a realm's authorization
endpoint, because Keycloak fetches a client metadata document, and stores a client for it,
on a request nobody has to be signed in for. Only the exact documents on the gateway's
list get through, and only requests written in the plain form in which there is one way to
read them ([MCP authorization](mcp.md#client-id-metadata-documents)). If you route to
Keycloak yourself, keep that question in the path, or set `MCP_CIMD_ENABLED=false`.

## Sign-in and tenant isolation

Use gateway discovery and the gateway code-exchange endpoint. Direct Keycloak discovery
bypasses application-membership and consent checks even though the resulting token still
has a valid realm signature.

Validate token signature, issuer, expiry and authorized party on every service. Browser
billing calls accept the app's own client, or the explicitly configured hosted-portal
client, while still resolving the user from the token subject. An app sees only its own
user-attribute namespace and membership.

Shared identity operations such as password changes, email verification changes and identity
deletion are restricted because they affect the same person across every app. An app's
delete-user operation means “leave this app”; platform erasure is a separate orchestrated
operation.

## Payment and application webhooks

- Subscribe only to the required provider events and verify signatures against the raw body.
- Use the documented Stripe API version; a valid signature does not make an incompatible
  payload schema safe to process.
- Treat provider event ids and app-supplied idempotency keys as part of duplicate prevention.
- Reconcile successful payments with webhook processing before issuing a second checkout.
- Full refunds and chargebacks can withdraw subscriptions, credits and licence entitlements;
  already-issued offline licence strings remain valid until their signed expiry.

For app GDPR webhooks, sign `<timestamp>.<raw-body>` with HMAC-SHA256. Reject stale
timestamps and compare signatures in constant time. Return success for an already-completed
operation so retries converge.

Webhook targets are checked for public resolved addresses, redirects are refused, and the
connection is pinned to the checked address. `GDPR_WEBHOOK_ALLOW_PRIVATE=true` is a local-development exception only; it does
not enable redirects or disable signature checks.

## Mail and pages

A non-secure SMTP connection must offer STARTTLS before credentials or message content are
sent. The explicit `requireTls: false` / `MAIL_SMTP_REQUIRE_TLS=false` setting is intended
only for a controlled test relay on a trusted network.

A mail server that an app declares is reached under the rules of the webhook targets: at a
public address, and at the one that was checked. `APP_SMTP_ALLOW_PRIVATE=true` lifts that
for every app, for an operator whose apps share a relay in the internal network. Whatever
such a server answers, one conversation with it takes two minutes at most.

Legal Markdown is rendered with raw HTML escaped. Theme values and custom CSS affect
user-facing pages and must be reviewed as application content. Keep third-party scripts,
tracking pixels and unexpected external assets out of sign-in, consent and checkout pages.

## Licence signing

Applications verify licences offline against a list of root public keys embedded at build
time. Private roots and per-app keys remain sealed at rest. Back up root exports and their
password separately, and test that a restore can open them.

Installation binding and release operations are conditional state transitions. Do not clear
`cluster_id` or its binding timestamps during routine licence re-issue. A holder release
must name its target installation; otherwise an old copied licence could bind somewhere
else.

## Production checklist

- Replace every example value and store secrets in an appropriate secret manager.
- Use separate sandbox and production credentials, databases, roots and webhook endpoints.
- Configure live provider keys with minimum practical permissions and verified webhooks.
- Enforce realm MFA policy appropriate to operator and customer risk; protect super-admins
  with MFA in particular.
- Set operator legal identity, reviewed legal documents and both platform-terms settings.
- Test sign-in, logout, consent, plan changes, refunds, suspension, export and erasure.
- Test database and licence-root restore, including `key_access.status: "ok"`.
- Keep images and dependencies updated and monitor service and migration logs.
- Run the unit and relevant end-to-end suites for every change; do not treat a successful
  HTTP `200` from a webhook as proof that its business effect occurred.

## Scope and upstream components

Keycloak, Postgres, Valkey, Traefik, Caddy, Stripe and Paddle have their own security
models and update channels. Review their configuration advisories as part of operating this
stack. The repository's [security policy](https://github.com/ittrail/saas-stack/blob/main/SECURITY.md)
defines supported project versions and coordinated disclosure.
