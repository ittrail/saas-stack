---
title: Authentication and consent
nav_order: 6
---

# Authentication, accounts and consent

Keycloak is the identity provider in the supplied deployment. The Auth Gateway sits in
front of it to add per-application membership, consent and account-selection behavior.
The default configuration uses one shared realm for SSO across all applications.

## The two URLs an app must not confuse

- **Issuer:** the public realm URL and the exact expected `iss` claim:
  `https://auth.example.com/realms/saas-stack`.
- **Discovery URL:** the address from which the application fetches OIDC metadata. Use the
  Auth Gateway:

```text
https://auth-gw.saas-stack.example.com/api/v1/demo-app/.well-known/openid-configuration
```

The gateway rewrites the `authorization_endpoint` to its own authorization route. That
redirect through the gateway is what invokes app-membership checks, the account selector
and the consent gate.

**Discovery directly at Keycloak bypasses those gateway features without necessarily
producing an error.** Token signatures and realm issuer validation still work, so the
missing gate can go unnoticed.

Send the authorization-code exchange to the gateway too:

```text
POST https://auth-gw.saas-stack.example.com/api/v1/demo-app/protocol/openid-connect/token
```

The response is Keycloak's own token response and validates against the realm JWKS. The
gateway also stamps the user's `app_access_demo-app` membership attribute after the
exchange. That update is asynchronous, so the attribute can be absent from the very first
token; do not make first sign-in depend on its presence there.

The [SDK guides](sdks.md) implement this split. If a container cannot resolve the public
hostname, configure a reachable discovery address while keeping the public issuer unchanged.

## Shared realm and per-tenant mode

The supplied Compose files set `SHARED_REALM_NAME=saas-stack`. Every app receives its own
OIDC client in that realm, while people have one identity and one SSO session across apps.

| Concern | Owner |
|---|---|
| App redirect URIs, web origins, post-logout URIs and branding | The app's declaration |
| Password policy, MFA requirement, lockout and SSO lifetimes | The operator's sign-in policy |
| Identity providers and realm self-registration | The operator |
| Keycloak SMTP and the selected realm themes | The operator / stack configuration |
| Per-app consent documents and app attributes | The app |

An app declaration containing `auth.passwordPolicy`, `auth.mfa`,
`auth.identityProviders` or `auth.registrationEnabled` is rejected with
`400 REALM_WIDE_SETTING`. Configure these in the portal's **Settings** pages instead.

With `SHARED_REALM_NAME` unset, the gateway creates one realm per app. The shared-realm
consent gate, account selector and theme convergence are not available in that mode; the
gateway enables Keycloak's own terms required action instead. That fallback is a single,
unversioned document rather than the stack's versioned consent system. The shared realm is
the fully supported configuration for the hosted experience.

## Identity providers

Configure Google, Microsoft and other providers in the portal under **Settings → Identity
providers**. They are realm-wide and are not part of an app declaration.

A provider callback names the realm and provider alias exactly, for example:

```text
https://auth.example.com/realms/saas-stack/broker/google/endpoint
https://auth.example.com/realms/saas-stack/broker/microsoft/endpoint
```

Enable the provider's account chooser where offered. Without it, a provider can silently
reuse the browser's current account, which makes switching accounts after logout
impossible.

**Microsoft: a new account confirms its address by mail.** Microsoft hands on the address
that the administrator of the account's own organisation entered, and does not check it.
The Auth Gateway therefore switches *Trust Email* off on a Microsoft provider that takes
accounts of any organisation, at every start. If all your people belong to one
organisation, set its tenant ID on the provider in Keycloak's admin console; *Trust Email*
is then yours to set.

Store provider client secrets in the portal or another operator-controlled
secret store, never in an application's registration payload.

## Signing out

Removing only the application's session cookie leaves the realm SSO session alive. The
next sign-in can then return the same person without asking for credentials.

For RP-initiated logout, redirect to the realm's `end_session_endpoint` with:

- `id_token_hint` from the completed sign-in; an expired ID token is accepted;
- `client_id`, normally `<appId>-app`;
- a `post_logout_redirect_uri` listed in the app's `auth.postLogoutRedirectUris`.

If the app declares no post-logout list, registration configures Keycloak's `+` shorthand,
which accepts the client's ordinary redirect URIs. Declare an explicit list when the
signed-out page is not one of those callbacks.

## Hosted user surfaces

Applications should link these pages rather than reimplement them:

| Surface | URL | Purpose |
|---|---|---|
| Account console | `https://auth.example.com/realms/saas-stack/account/` | Password, MFA, sessions, devices and linked identity providers |
| Account page | `https://auth.example.com/account` | Apps used by the person, complete data export and account deletion |
| App hub | `https://auth.example.com/` and `/dashboard` | Apps available to the signed-in person |
| Hosted plan page | `https://auth.example.com/apps/demo-app/plan` | Current entitlement, catalogue, changes, cancellation, invoices and credits |
| Order page | `https://auth.example.com/order/<id>` | Price, term, legal notices and the obligation-to-pay confirmation before checkout |
| Cancellation page | `https://auth.example.com/apps/demo-app/cancel` | Cancellation to the end of the term without requiring sign-in |
| Legal pages | `https://auth.example.com/legal/{imprint,privacy,terms}` | Operator identity, privacy notice and platform terms |

For a themed account-console link, add the app's client id and an allowed return URL:

```text
https://auth.example.com/realms/saas-stack/account/?referrer=demo-app-app&referrer_uri=https://demo-app.example.com/
```

The plan page uses the same public PayGate APIs as the embeddable widgets. Compose sets
`STACK_PORTAL_CLIENT_ID=admin-portal-app` so the portal's own user token is accepted for
this hosted page; user identity still comes from that token's `sub`.

### Data export and deletion

The account page invokes the stack's cross-app export and erasure orchestration for the
session's own subject. Export combines identity, consent, billing and every member app's
response. Erasure calls app webhooks first, removes PayGate and consent data, and only
then deletes the Keycloak identity. A failure is reported rather than leaving an identity
deleted while app data remains.

Keycloak's own *Delete account* step removes the identity alone. The Auth Gateway keeps it off,
so the account console has no such button: link to the portal's `/account/delete`
(`deleteAccountUrl()` in the [SDKs](sdks.md)).

Statutorily retained accounting rows are redacted rather than treated as ordinary session
data. Applications must implement the documented webhooks and idempotent responses; see
[GDPR integration](gdpr.md).

## Versioned consent

The shared-realm gate presents two kinds of document:

1. The **platform document**, configured by the operator and requested once per version
   across the stack.
2. The app's ordered **consent documents**, each with its own key, version, URL, title and
   required/optional setting.

The platform document is configured with both:

```sh
PLATFORM_TERMS_URL=https://auth.example.com/legal/terms
PLATFORM_TERMS_VERSION=1.0
```

If either is absent, the platform document is not requested. The optional
`APP_TERMS_DEFAULT_URL` and `APP_TERMS_DEFAULT_VERSION` provide a default app document for
apps that declare none.

An app can use the one-document shorthand:

```json
{
  "terms": {
    "version": "1.0",
    "url": "https://demo-app.example.com/terms",
    "title": { "en": "Terms of Service", "de": "Nutzungsbedingungen" }
  }
}
```

Or declare an ordered list:

```json
{
  "consents": [
    {
      "key": "terms",
      "version": "1.0",
      "url": "https://demo-app.example.com/terms",
      "title": { "en": "Terms of Service" },
      "required": true
    },
    {
      "key": "dpa",
      "version": "1.0",
      "url": "https://demo-app.example.com/dpa",
      "title": { "en": "Data Processing Agreement" }
    },
    {
      "key": "marketing",
      "version": "1",
      "url": "https://demo-app.example.com/marketing",
      "title": { "en": "Product news by email" },
      "required": false
    }
  ]
}
```

Do not send `terms` and `consents` together. `required` defaults to `true`. An optional
refusal is recorded as a decision, just like an acceptance.

### Version and merge rules

- Raising a document version asks users again and preserves earlier records.
- Changing the URL or title of an existing `(key, version)` is refused with
  `TERMS_VERSION_IMMUTABLE`.
- Removing a key from the list stops requesting it; existing records remain exportable.
- An omitted `consents` block keeps stored declarations. `null` or `[]` clears the app's
  own documents.
- `platform` is a reserved consent scope and cannot be used as an app id.

### Enforcement and failure behavior

The gate evaluates outstanding documents on interactive sign-in. The token endpoint fails
closed if consent state cannot be read. Declining ends the sign-in and returns an OIDC
`access_denied` error; a silent `prompt=none` request receives `consent_required` so the
app can restart interactively.

An app's sign-in that starts at Keycloak's own authorization endpoint goes to the gate
first: Traefik asks the gateway before Keycloak sees a request of a client `<app>-app`, and
one the gate did not let through is sent to the app's address on the gateway with everything
it asked for. Three kinds of request get another answer:

- a silent check (`prompt=none`) in a frame gets `login_required` at the app, because the
  gate's cookie does not travel into a frame of another site;
- a request object (`request`, or a `request_uri` that Keycloak did not issue) is refused,
  because the gate cannot read what it asks for;
- a request the app pushed to Keycloak with its client secret (PAR) passes. Start these at
  the gateway as well, as the SDKs do, or the person meets no gate.

A direct grant, or a refresh token somebody already holds, does not pass through an
interactive gate. Resource servers that need an
independent consent check, especially MCP servers, should call the documented consent-status
endpoint. See [MCP authorization](mcp.md).

Consent records live in `platform_db`. The gateway database role can read and append
records but cannot update or delete the acceptance history. GDPR erasure removes
person-linked records and retains only anonymous aggregates.

## Operator pages and policy

The portal's `super-admin` role provides:

- `/apps`: app registration keys, configuration and status;
- `/users`: the cross-app directory, membership, consent, subscription and licence details;
- `/subscriptions` and `/transactions`: cross-app billing views;
- `/settings`: self-registration, email verification, SMTP, identity providers, sign-in
  policy and licence roots.

The sign-in policy controls password rules, optional/required MFA, lockout and session
lifetimes. Required MFA enforces authenticator setup during sign-in for accounts that do
not yet have one.

An operator suspends an abusive account rather than deleting it: suspension disables the
identity, records the actor and reason, ends sessions and tokens, revokes consent and
calls member apps' optional suspension webhooks. See [Operations](operations.md#suspending-a-user)
and the [application webhook contract](gdpr.md#suspend-user-endpoint-optional).

## Branding checklist

Per-app `theme` configuration applies to login pages, gateway pages, the account console,
plan and order pages, and MCP CLI consent. Mail branding and templates are configured in
the app's `email` block.

Before releasing an app, exercise every page in every supported language:

- sign-up, sign-in, wrong password, reset, MFA and email verification;
- consent acceptance and decline, including CLI scopes with localized display names;
- app hub, account console, plan, order and cancellation pages;
- transactional and Keycloak account mail.

Check primary and secondary buttons separately, narrow screens, logo/title placement and
custom-CSS selectors. Widgets use shadow DOM, so style them through their documented CSS
variables and `::part` hooks rather than ordinary global selectors.
