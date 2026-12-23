---
title: MCP authorization
nav_order: 9
---

# MCP authorization

An onboarded app can be a **Model Context Protocol server**, with the stack as
its OAuth authorization server. An AI agent — Claude, ChatGPT, anything that
speaks MCP — registers itself, sends the user through a consent screen, and
receives an access token bound to that one app.

It is configuration, not per-app code. Declare an `mcp` block and the stack
creates the scopes, binds issued tokens to the app's resource, and opens
dynamic client registration under policy.

```jsonc
"mcp": {
  // The resource identifier. It appears in every issued token's `aud` and in
  // the app's own RFC 9728 metadata, so it is immutable once clients exist.
  "resourceUrl": "https://app.example.com/mcp",

  "scopes": [
    { "name": "myapp:things:read",  "displayName": { "en": "View your things" } },
    { "name": "myapp:things:write", "displayName": { "en": "Create and change things" } }
  ],

  "dcr": {
    "enabled": true,
    // Optional: can only RAISE the realm's cap above the operator's
    // MCP_DCR_MAX_CLIENTS (default 5000), never lower it.
    "maxClients": 500,
    "consentRequired": true,
    // Optional: hosts your MCP clients' redirect URIs live on, beyond
    // loopback and the MCP client vendors the stack already trusts.
    "trustedHosts": ["agent.example.com"]
  },

  // Optional: a static public client for a command-line tool of your own
  // (the Git Credential Manager, say). 3 to 64 of a-z, 0-9, "-"; never
  // `<appId>-app` or a client the stack or Keycloak owns.
  "cliClient": { "clientId": "myapp-git", "displayName": "My App Git" }
}
```

**A CLI client.** `mcp.cliClient` makes the stack keep one Keycloak client for
your tool: public, authorization code with PKCE (S256) on a loopback redirect
(`http://127.0.0.1/*`, `http://localhost/*`, any port) or the device flow, no
direct grants, consent screen on, full scope off. It holds exactly your
`scopes` and `offline_access` as optional scopes (plus `basic` as its one
default scope) and nothing else: it does not inherit other apps' scopes from
the realm. Not `profile` and `email`: Keycloak would list them on the consent
screen in its own words, and your scopes carry the `email` and
`email_verified` claims already. A token carries your audience only when the tool asks
for one of your scopes (it must, because without `resource` the consent gate
resolves the app from the scope). Registering converges it in place (never
delete and recreate: that would end every user's stored refresh token). A
registration WITHOUT `cliClient` only **disables** the client, preserving
existing refresh tokens; declaring it again re-enables it. The stack deletes it when the
`mcp` block is revoked or when you declare a different `clientId`. The id may
not be `<appId>-app` or a client the stack or Keycloak owns. The stack finds
the CLI clients it made by searching the attribute `stack.mcp.cli.app`, which
Keycloak allows only because the shared compose lists it in
`KC_SPI_CLIENT__JPA__SEARCHABLE_ATTRIBUTES`; without that line every
registration with an `mcp` block fails with "not allowed for search". The device flow
does not pass the stack's consent gate; your resource server's consent-status
check is what holds a person who never accepted your documents. The client's
sign-in and consent pages wear your app's `theme`: the login theme's
`/branding/<clientId>` (admin portal) asks the gateway
`GET /internal/clients/<clientId>/app` (platform key), which names your app
only for a client carrying the stack's `stack.mcp.cli.app` marker. A client
anybody can register (an MCP connector, through DCR) never gets an app's look.

**Scope naming: `<appId>:<resource>:<action>`.** Scopes live in the shared
realm, so they must not collide between apps, and a user reading a consent
screen should be able to tell which app is asking. Renaming a scope after
connectors exist in the wild breaks them, so fix the name before you publish.

**Translated consent texts.** A scope's `displayName` is keyed by locale.
With `en` alone it is the scope's plain consent text, as it always was. Name
another locale too (`{ "en": "View your sites", "de": "Deine Seiten ansehen" }`)
and the stack writes one realm text per locale under
`stack-scope.<scope name with ":" as ".">` and points the consent text at it,
so Keycloak shows the reader's language and falls back to `en` (the scope's
name, if you declared no `en`). Converged on every registration: a changed text
is rewritten, a locale you drop loses its text, and no other key is touched.
Locale codes look like `de` or `pt-BR`; a key that is no locale code is skipped
with a warning.

### How tokens get bound to your app

Each declared scope becomes a Keycloak client scope carrying an audience
mapper for `resourceUrl`, registered as **optional** — on your app's own client
and as a realm default-optional scope, so a client that registers without
naming any scope can still ask for it. The audience therefore appears only when
a client actually requests one of your scopes — a client belonging to another
app never receives your audience, which is what makes one shared realm safe.

The same scopes put `email` and `email_verified` into the access token, because
a resource server meeting a person for the first time through an MCP token has
nothing else to create an account from.

Registration **converges**: an existing scope is brought in line with the
declaration — attributes, and the audience of a changed `resourceUrl` — rather
than left as it was.

This composes with discovery for free: an MCP client reads `scopes_supported`
from your RFC 9728 metadata, asks for those scopes, and the right `aud` follows.
Nothing has to be configured on the client side.

> **Note on RFC 8707.** The MCP specification has clients send a `resource`
> parameter. Keycloak 26.5 ignores it — a nonsense resource is neither honoured
> nor rejected — so audience binding cannot come from the request and comes from
> the requested scope instead. What a client observes is the same: it receives a
> token whose `aud` is the resource it asked to reach. The mechanism differs from
> the letter of the spec, which is worth stating in any connector submission
> rather than leaving a reviewer to find it. Keycloak 26.6 added RFC 8707 as an
> **experimental** feature flag; keep it **off**, and keep `cimd` (client ID
> metadata documents) off too — both bypass assumptions the audience binding,
> the registration policies and the MCP consent gate below are built on.

### MCP sign-ins pass the consent gate

**The consent gate is never bypassed** ([Versioned consent](authentication.md#versioned-consent)). An MCP client finds the
authorization server from your RFC 9728 metadata — the realm issuer — and reads
the realm's RFC 8414 document at the path-insertion URL:

```
https://auth.{domain}/.well-known/oauth-authorization-server/realms/{realm}
https://auth.{domain}/.well-known/openid-configuration/realms/{realm}
```

The auth-gateway serves those two (Traefik routes them to it): Keycloak's own
document, with exactly one field changed for the shared realm —

```
authorization_endpoint = {AUTH_GATEWAY_PUBLIC_URL}/api/v1/_mcp/realms/{realm}/auth
```

— and `issuer` untouched, so strict clients' RFC 8414 issuer check still passes.
The realm-path documents (`/realms/{realm}/.well-known/…`) that app OIDC
libraries read are not changed.

The MCP gate works out which app is meant — the `resource` parameter against
the apps' `resourceUrl` (trailing slash ignored), else a requested scope that is
one of an app's MCP scopes — and runs the same gate as a browser sign-in: login
(on a page branded as your app), the documents the person has not accepted,
membership and `acceptNewUsers`. Then it sends the browser to Keycloak with the
client's original parameters; Keycloak shows its own consent screen for the
client and redirects to it with the code and `iss`. A decline reaches the client
as `error=access_denied` with `iss`, but only at a redirect URI the client
registered. A request that names no app, uses a registered app's own client,
mixes in another app's scopes, or carries a request object is refused on the
stack's error page.

**Steering is not a lock**: a client can ignore discovery and authorize at
Keycloak directly. So the resource server checks, before it serves a person's
MCP token (with the platform admin key):

```
GET /api/v1/apps/{app_id}/users/{user_id}/consent/status
→ 200 { "appId": "myapp", "userId": "<uuid>",
        "gate": "enabled" | "disabled",
        "complete": true | false,
        "outstanding": [{ "scope": "platform", "key": "terms", "version": "…", "required": true }] }
```

`complete` means no **required** document is outstanding — the gate's own rule,
computed by the gate's own code. With no gate built it is `gate: "disabled"`,
`complete: true`. `400` for a user id that is not a uuid, `404` for an unknown
app. An incomplete status should send the person to sign in through the gate
(any interactive sign-in to the app will do) rather than serve the call.

### Dynamic client registration

`dcr.enabled` opens **anonymous** registration at
`/realms/{realm}/clients-registrations/openid-connect`, which is what connector
directories require. It is the only registration provider the stack exposes: Traefik refuses
every other path under `clients-registrations` (`default`, `saml2`), which would
let a caller choose a client id and attributes (mcp.md, "The
registration endpoint").

Keycloak ships a `trusted-hosts` policy with an empty allow-list that rejects
every anonymous registration; that is the default, and it is why the endpoint is
inert until you ask for this. Enabling MCP **narrows** that policy rather than
removing it, and bounds registration with the rest:

| Policy | Effect |
|---|---|
| Trusted Hosts | the *sender* of a registration is not checked (registrations come from users' machines and the vendors' clouds), but every URI the client registers, its logo, terms and keys included, must be on a trusted host: `localhost`, `127.0.0.1`, `claude.ai`, `claude.com`, `anthropic.com`, `chatgpt.com`, `openai.com`, `persistent.oaistatic.com` (ChatGPT's logo), `vscode.dev`, `insiders.vscode.dev`, plus the operator's `MCP_DCR_TRUSTED_HOSTS` (auth-gateway env, comma-separated) and every app's `dcr.trustedHosts`. `https://evil.example/cb` is refused. |
| Max Clients | caps the realm at `max(MCP_DCR_MAX_CLIENTS, dcr.maxClients)` clients — the operator's number (auth-gateway env, default 5000), which an app can raise and never lower. It counts **every** client in the realm, and at the cap every new registration fails for all apps; see *Keeping the client register bounded* below |
| Consent Required | a registered client can never skip the user |
| Allowed Client Scopes | a registered client may only ask for `openid`, `profile`, `email`, `offline_access` and the declared MCP scopes of the apps on the stack — the union, so a second app never removes the first one's |
| PKCE (client policy `mcp-dcr-pkce`) | every anonymously registered client is configured for PKCE S256, and Keycloak refuses its authorization requests without it |

The realm is shared, so every list is merged with what is there: an operator's
own trusted hosts and client policies survive every registration. The hosts of a new
release and of `MCP_DCR_TRUSTED_HOSTS` reach the realm when the auth-gateway starts.

**A client that names another host** gets `403` when it registers, and the answer says
that the policy *Trusted Hosts* refused it, but not which host it was: that is in what the
client says about itself. A sign-in may end on a host you add, so look at it first. Then
name it in `MCP_DCR_TRUSTED_HOSTS` and run `docker compose up -d auth-gateway`.

A registered client can do exactly one thing: ask a user to log in and consent.
It cannot read other clients or administer anything. Confusable client names on
the consent screen are inherent to dynamic registration everywhere, including
the specification's own guidance; the screen shows the name the client chose for
itself.

### Keeping the client register bounded

Every connector anyone adds registers its own client, and Keycloak removes
none of them. The auth-gateway therefore runs a cleanup (shared-realm mode):
a client created by anonymous registration — internal id equal to its
`clientId`, a UUID — that was **never seen in use** is deleted
`MCP_DCR_ABANDONED_HOURS` after the cleanup first saw it, one that **was in
use** is deleted `MCP_DCR_INACTIVE_DAYS` after it was last seen holding a
session or an offline session. Anything the cleanup is unsure about is
kept: a new client, a failed Keycloak call, Redis being down. At most 1000
go per run.

**A deleted client strands a connector that still holds its id**: claude.ai
does not re-register, and its user has to remove and re-add the connector.
Hence the long defaults, and `MCP_DCR_CLEANUP_DRY_RUN=true` to see what would
go before anything does. The MCP specification (2026-07-28) deprecates DCR
for Client ID Metadata Documents partly because of this pile-up; the cleanup
is the stop-gap until Keycloak's CIMD support is usable.

After each run the operator is mailed, at most once a day, when the realm
holds `MCP_DCR_ALERT_PERCENT` of its cap or more — subject
`[SaaS Stack] Keycloak realm saas-stack at 82% of its client cap (4100/5000)` —
through the `KEYCLOAK_SMTP_*` relay ([§ 17.4](email.md#174-environment-variables)).

On **auth-gateway**:

| Variable | Default | |
|---|---|---|
| `MCP_DCR_MAX_CLIENTS` | `5000` | The realm's client cap. An app's `dcr.maxClients` can only raise it, and no registration lowers it. Raised on the realm at every gateway boot, never lowered by the gateway; lowering is done in Keycloak's admin console. |
| `MCP_DCR_CLEANUP_INTERVAL_MINUTES` | `60` | `0` disables the cleanup. Replicas take turns through a Redis lock. |
| `MCP_DCR_ABANDONED_HOURS` | `72` | For a client never seen in use, counted from when the cleanup first saw it. |
| `MCP_DCR_INACTIVE_DAYS` | `90` | For a client once seen in use, counted from when it last was. |
| `MCP_DCR_CLEANUP_DRY_RUN` | `false` | Log what would be deleted; delete nothing. |
| `MCP_DCR_ALERT_EMAIL` | *(empty)* | Comma-separated recipients of the capacity alert; empty sends none. |
| `MCP_DCR_ALERT_PERCENT` | `80` | How full, in percent of the cap, before the alert goes out. |

The rules and their reasons: `mcp.md`, "Keeping the client
register bounded".

### Adding MCP to an app that already exists

MCP is not onboarding-only. The ordinary way to add it later is to **register
the app again** with an `mcp` block: onboarding converges ([App onboarding](onboarding.md#onboarding-your-first-saas-app)), so the app picks
up MCP on its next deploy without anything special.

The internal route is the manual equivalent, for an app you cannot redeploy
right now:

```bash
curl -X POST -H "Authorization: Bearer $PLATFORM_ADMIN_KEY" \
  -H "Content-Type: application/json" -d @mcp.json \
  https://auth.example.com/internal/tenants/myapp/mcp
```

Either path is safe to re-run: existing scopes are converged to the declaration
and the policies are merged, never shrunk.

`DELETE` on the same route (the same body) withdraws an app: its scopes are
deleted — which cuts every existing client off its audience within one token
lifetime — and leave the allowed list, and anonymous registration is locked
again only once no other app's MCP scope is still allowed.

### What this does not decide

**How users get an account.** The `mcp` block does not touch this, but neither
is it yours to choose per app — `registrationEnabled` and `identityProviders`
are **stack-owned** ([§ 8.0](onboarding.md#80-what-an-app-may-declare)) and a declaration carrying either is a
`400 REALM_WIDE_SETTING`. Realm self-registration is an operator setting from
the moment the realm exists; identity providers are applied **realm-wide** by
the operator, so in shared-realm mode one app
sending them rewrites the identity-provider list for every app on the stack.
Both are an operator's settings on the realm ([Operator pages and policy](authentication.md#operator-pages-and-policy)), not a per-app switch.

One consequence is worth knowing rather than enforcing: an app that wants to
appear in a public connector directory needs *some* path by which a stranger can
obtain an account — and getting one is a conversation with whoever runs the
stack, not a field in your declaration.

### Provider support

`configureMcp` is **optional** on the `AuthProvider` interface — dynamic client
registration and per-scope audience binding are not universal. Onboarding an app
with an `mcp` block against a provider that does not implement it fails loudly,
because an app whose MCP endpoint nobody can authorize is worse than a refused
onboarding.

---
