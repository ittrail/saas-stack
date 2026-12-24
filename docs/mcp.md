---
title: MCP authorization
nav_order: 9
---

# MCP authorization

An onboarded app can be a **Model Context Protocol server**, with the stack as
its OAuth authorization server. An AI agent — Claude, ChatGPT, anything that
speaks MCP — signs in by a document that describes it, or registers itself,
sends the user through a consent screen, and receives an access token bound to
that one app.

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

  // Lets MCP clients nobody set up for the app sign in to it: the ones that
  // register themselves, and the ones that bring a metadata document.
  "dcr": {
    "enabled": true,
    // Optional: can only RAISE the realm's cap above the operator's
    // MCP_DCR_MAX_CLIENTS, never lower it. Above 5000 it takes the platform key.
    "maxClients": 500,
    "consentRequired": true,
    // Optional, and only with the platform key: hosts your MCP clients'
    // redirect URIs live on, beyond loopback and the MCP client vendors the
    // stack already trusts.
    "trustedHosts": ["agent.example.com"]
  },

  // Optional: a static public client for a command-line tool of your own
  // (the Git Credential Manager, say). 3 to 64 of a-z, 0-9, "-"; never
  // `<appId>-app` or a client the stack or Keycloak owns.
  // `"deviceFlow": true` adds sign-in on a machine without a browser; see below.
  "cliClient": { "clientId": "myapp-git", "displayName": "My App Git" }
}
```

**A CLI client.** `mcp.cliClient` makes the stack keep one Keycloak client for
your tool: public, authorization code with PKCE (S256) on a loopback redirect
(`http://127.0.0.1/*`, `http://localhost/*`, any port), no direct grants, consent screen on, full scope off. It holds exactly your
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
registration with an `mcp` block fails with "not allowed for search". The client's
sign-in and consent pages wear your app's `theme`: the login theme's
`/branding/<clientId>` (admin portal) asks the gateway
`GET /internal/clients/<clientId>/app` (platform key), which names your app
only for a client carrying the stack's `stack.mcp.cli.app` marker. A client
anybody can register (an MCP connector, through DCR) never gets an app's look.

**The device flow** (RFC 8628) signs a tool in on a machine without a browser: the
tool shows a code, and the person enters it on another device. It is off unless
the app declares `"deviceFlow": true` on its `cliClient`, because the code decides
who gets the tokens, not the person: somebody can ask for a code themselves and send
the link to one of your customers, who then sees the real sign-in page and your
app's consent page. The consent page asks people to say yes only to a sign-in they
started. The flow does not pass the stack's consent gate either; your resource
server's consent-status check is what holds a person who never accepted your
documents. A token the person creates in your app is the safer way in for such a
machine. For every other client of the realm a device code is over after a second:
clients that register themselves may name the grant, as VS Code does, but cannot
use it. A client you set up in Keycloak by hand needs its own *OAuth 2.0 Device
Code Lifespan* for it.

**Scope naming: `<appId>:<resource>:<action>`.** Scopes live in the shared
realm, so they must not collide between apps, and a user reading a consent
screen should be able to tell which app is asking. Renaming a scope after
connectors exist in the wild breaks them, so fix the name before you publish.

**A scope has one owner, and so has a `resourceUrl`.** A scope puts its app's
audience into the token, so a second app that declared it would move every token
of the first. A registration is refused with `409 MCP_SCOPE_TAKEN` when a scope

- begins with the id of another registered app, a reserved one included;
- is declared by another app already;
- or is a client scope of the realm that is no app's, such as `email`;

and with `409 MCP_RESOURCE_TAKEN` when the `resourceUrl` is another app's. Nothing is
written then. The platform key is held to it like an app key. A scope that does not
begin with an app id is the app's that declared it first; what an app has declared
before goes on working, whatever it is called.

In Keycloak, the attribute `stack.mcp.app` on the client scope names the owner. Scopes
from before that attribute get it when the auth-gateway starts, by the same rule; where
two apps had both declared one, the name decides, and then the app that was registered
first. The other one's next registration is refused until it renames the scope.
Scopes of an app that was deleted for good keep its mark:
`DELETE /internal/tenants/<that app>/mcp` gives them up.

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

That holds because the stack names the scopes of every client it creates.
Keycloak gives a new client the realm's default-optional scopes, which are all
the apps' MCP scopes; `<appId>-app` gets the realm's other scopes and the ones
its own app declares. Clients from before this rule are freed of the other
apps' scopes once, when the auth-gateway starts, and its log names what went.
If one of them has to hold another app's scope, attach it in Keycloak
(*Clients* → *Client scopes*): after that start, nothing takes it off again.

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
> **experimental** feature flag, `resource-indicators`; keep it **off**: the
> audience binding and the MCP consent gate below are built on Keycloak
> ignoring the parameter.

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

**Steering is not a lock for a client that registered itself**: it can ignore
discovery and authorize at Keycloak directly. (One that signs in by its metadata
document cannot; see below.) So the resource server checks, before it serves a person's
MCP token (with the platform admin key):

```
GET /api/v1/apps/{app_id}/users/{user_id}/consent/status
→ 200 { "appId": "myapp", "userId": "<uuid>",
        "gate": "enabled" | "disabled",
        "admitted": true | false,
        "complete": true | false,
        "outstanding": [{ "scope": "platform", "key": "terms", "version": "…", "required": true }] }
```

`complete` means the gate would let this person into the app: no **required**
document is outstanding, computed by the gate's own code, and `admitted` is true.
`admitted` is false for somebody who is not a member of an app that declared
`acceptNewUsers: false`; nothing they accept changes that, so don't create an
account for them. With no gate built the answer is `gate: "disabled"`
and no document is outstanding; `admitted` counts all the same. `400` for a user id that is not a
uuid, `404` for an unknown app, and for an unknown user where the app takes nobody new in. An incomplete status should send the person to sign in through the gate
(any interactive sign-in to the app will do) rather than serve the call.

### Client ID Metadata Documents

A client with a **Client ID Metadata Document** (CIMD) does not register. Its
`client_id` is the `https` URL of a document its vendor publishes, with its
name, its redirect URIs and its keys, and Keycloak reads that document when the
client first signs somebody in. MCP 2026-07-28 prefers this over dynamic
registration, and it suits a shared realm better: one Keycloak client per
product instead of one per connector, and nothing to clean up.

An app opts in with the same `dcr.enabled`: it says that MCP clients nobody set
up for the app may sign in to it, whichever way they introduce themselves.

**Which documents.** Only the ones on the stack's list, compared character for
character:

| Client | `client_id` |
|---|---|
| Claude (web, desktop, mobile) | `https://claude.ai/oauth/mcp-oauth-client-metadata` |
| Claude, signing with a key of its own | `https://claude.ai/oauth/mcp-oauth-client-metadata/confidential_client` |
| Claude Code | `https://claude.ai/oauth/claude-code-client-metadata` |
| ChatGPT | `https://chatgpt.com/oauth/client.json` |
| Codex | `https://chatgpt.com/oauth/codex/client.json` |
| Visual Studio Code | `https://vscode.dev/oauth/client-metadata.json` |
| Visual Studio Code Insiders | `https://insiders.vscode.dev/oauth/client-metadata.json` |
| Zed | `https://zed.dev/oauth/client-metadata.json` |
| OpenCode | `https://opencode.ai/oauth/opencode/client.json` |

`MCP_CIMD_CLIENT_IDS` adds others. There are no wildcards, on purpose: Keycloak
keeps a client for every document URL it ever accepts
([keycloak#50532](https://github.com/keycloak/keycloak/issues/50532)), it
creates it on a request nobody has to be signed in for, and its own policy can
only name hosts, not paths.

**The list decides who can sign in.** The discovery document advertises
`client_id_metadata_document_supported: true`, and a client that knows CIMD then
stops registering. One whose document is not on the list is refused, on the
stack's error page, until you add it. Its document may name other hosts than its
own, for a redirect or a logo; those go into `MCP_DCR_TRUSTED_HOSTS`. Look at
the redirect URIs before you add a document: a sign-in ends at one of them.
Clients that do not know CIMD go on registering as before.

**How it is held.** Traefik asks the auth-gateway about every request to the
realms' authorization endpoint before Keycloak sees it (`keycloak-authorize` in
`compose.yaml`):

- a document that is not listed gets the error page, and Keycloak never
  hears of it: no client is created, nothing is fetched;
- a listed one needs a pass from the consent gate. The gate notes the exact
  request it let through, for ten minutes and for one use; without that note the
  browser is sent to the gate first. A `client_id` anybody can read must not be
  a way to write a link around the gate;
- an app's own client, `<app>-app`, needs such a pass too
  ([Enforcement and failure behavior](authentication.md#enforcement-and-failure-behavior));
- every other request passes at once, without a look at Valkey.

**A request has to be written the way clients write one**, whoever sends it, or it is
answered `400 invalid_request`: `name=value` pairs joined by `&`, names of letters,
digits, `.`, `_`, `~` and `-`, every `%` followed by two hexadecimal digits, no raw
`;`, `#` or non-ASCII character, exactly one `client_id`, and nothing twice but
`resource`. An empty pair, as in `a=1&&b=2`, is skipped. OAuth libraries write nothing
else. Keycloak reads much more than that, and some of it differently from every other
parser, so a looser request could name one client to the check and another to Keycloak.

The question fails closed: with the auth-gateway down, sign-ins do not start. It
answers on a port of its own (`3010`, reachable inside the stack's network only)
from the first second of its start, before it has reached Keycloak
([how long a restart takes](operations.md#auth-gateway-restarts)).

**If something gets past it all the same**, the damage is bounded. The auth-gateway
looks every 30 seconds which clients Keycloak made from documents. More than 25 for
documents that are not on the list switch documents off: the policy leaves the realm,
so Keycloak makes no more of them; discovery stops offering them; the clients nobody
listed are deleted, so that they do not use up the cap for registrations
(`MCP_DCR_MAX_CLIENTS`); and `MCP_DCR_ALERT_EMAIL` gets a mail. They stay off until the
auth-gateway is restarted. So what can pile up is what fits into those 30 seconds, and
Traefik lets one address start 20 sign-ins a second.

**What Keycloak does with a document.** It fetches it over HTTPS from the listed
hosts only, follows no redirect, and refuses one whose URIs lie outside the
document's own host, the vendors' domains and `MCP_DCR_TRUSTED_HOSTS`. The client
it makes needs the user's consent and PKCE (S256), gets no roles, and holds the
realm's optional scopes; an app that registers later adds its own MCP scopes to
it. Keycloak reads the document again when its cache time is over, and keeps the
scopes. The policy behind this is the client policy `mcp-cimd`. The auth-gateway
writes it, checks it every 30 seconds and puts it back if it was changed, so do not
edit it. It takes it out when Keycloak runs without the feature.

| Variable | Default | |
|---|---|---|
| `MCP_CIMD_ENABLED` | `true` | `false` and `docker compose up -d` turn it off, in the auth-gateway and in Keycloak: the policy leaves the realm, no discovery document offers it, and new connections register dynamically. A connector that signed in with CIMD cannot sign in again until it is connected anew. |
| `MCP_CIMD_CLIENT_IDS` | *(empty)* | Comma-separated documents, added to the list above. Whole `https` URLs without port, query or wildcard; an entry that is none is left out, with an error in the auth-gateway's log. |

Turning it off restarts Keycloak too, and sign-ins pause for as long as that takes.
`docker compose up -d auth-gateway` alone turns it off without that pause: every
document is refused and none is offered to MCP clients at once, and only Keycloak's own
discovery document at `/realms/{realm}/.well-known/` goes on naming the feature until
Keycloak is recreated.

CIMD is an **experimental** feature of Keycloak. Before you go back to a release
from before it, read [Going back](upgrading.md#going-back).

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
| Trusted Hosts | the *sender* of a registration is not checked (registrations come from users' machines and the vendors' clouds), but every URI the client registers, its logo, terms and keys included, must be on a trusted host: `localhost`, `127.0.0.1`, `claude.ai`, `claude.com`, `anthropic.com`, `chatgpt.com`, `openai.com`, `persistent.oaistatic.com`, `vscode.dev`, `insiders.vscode.dev`, `code.visualstudio.com`, `zed.dev`, `cdn.zed.dev`, `opencode.ai`, plus the operator's `MCP_DCR_TRUSTED_HOSTS` (auth-gateway env, comma-separated; `*.example.com` trusts a whole domain) and the `dcr.trustedHosts` of apps registered with the platform key. `https://evil.example/cb` is refused. |
| Max Clients | caps the realm at `max(MCP_DCR_MAX_CLIENTS, dcr.maxClients)` clients — the operator's number (auth-gateway env, default 5000), which an app can raise and never lower. It counts **every** client in the realm, and at the cap every new registration fails for all apps; see *Keeping the client register bounded* below |
| Consent Required | a registered client can never skip the user |
| Allowed Client Scopes | a registered client may only ask for `openid`, `profile`, `email`, `offline_access` and the declared MCP scopes of the apps on the stack — the union, so a second app never removes the first one's |
| PKCE (client policy `mcp-dcr-pkce`) | every anonymously registered client is configured for PKCE S256, and Keycloak refuses its authorization requests without it |

The realm is shared, so every list is merged with what is there: an operator's
own trusted hosts and client policies survive every registration. And because a host or
a higher cap holds for every app, an app's own key cannot add either: a registration that
tries is refused with `400 REALM_WIDE_SETTING`. What the app's record holds already may be
repeated. The hosts of a new
release and of `MCP_DCR_TRUSTED_HOSTS` reach the realm when the auth-gateway starts.

**The stack's own list has exact hosts only, while a listed metadata document (above) may
name any host of the vendors' domains:** anybody can send a registration, and its redirect
may go to every host on this list, but a document counts only at its listed address, so
there the wider list lets nobody else in and keeps users signing in when a vendor moves its logo.

**Hosts are only added, never taken out.** One that you take out of `MCP_DCR_TRUSTED_HOSTS`
stays trusted until you delete it in Keycloak too (*Clients* → *Client registration* →
*Anonymous access policies* → *Trusted Hosts*). One of the stack's own list that you delete
there is back after the auth-gateway's next start.

**A client that names another host** gets `403` when it registers, and the answer says
that the policy *Trusted Hosts* refused it, but not which host it was: that is in what the
client says about itself, such as its metadata document. A sign-in may end on a host you
add, so look at it first. Then name it in `MCP_DCR_TRUSTED_HOSTS` and run
`docker compose up -d auth-gateway`.

A registered client can do exactly one thing: ask a user to log in and consent.
It cannot read other clients or administer anything. Confusable client names on
the consent screen are inherent to dynamic registration everywhere, including
the specification's own guidance; the screen shows the name the client chose for
itself.

### Keeping the client register bounded

Every connector that registers dynamically has its own client, and Keycloak
removes none of them. The auth-gateway therefore runs a cleanup (shared-realm mode):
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
for Client ID Metadata Documents partly because of this pile-up.

A client made from a **metadata document** is one for everybody who uses that
product, so a listed one is never deleted. One that is not on the list — you took
its entry out, say — goes on the next run, unless somebody still holds a session
with it.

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

`DELETE` on the same route (the same body) withdraws an app: its own scopes are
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
