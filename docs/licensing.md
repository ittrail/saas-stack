---
title: Offline licences
nav_order: 10
---

# Offline licence issuance

Some apps on this stack are sold as software the customer runs themselves. Those
installations need a licence they can check **offline** — no call home, no
licence server — and the stack is where that belongs, because the subscription
is already here.

### The trust model

> **N roots per stack instance, one of them active. A signing key per
> registered app. The licence carries its own certificate.**

- **N root keypairs** (`LICENSE_ROOT_COUNT`, default 10) are generated at the
  stack's first bootstrap, and exactly one is marked **active**. Every app
  bakes in **all N public keys**; the active one signs.

  That is the whole point of pre-generating them: rotation costs nothing later.
  Retiring a root is activating the next one — every binary already trusts it,
  so nothing is rebuilt or redistributed. Generating a *new* root afterwards
  still works, but its public key only reaches customers in the next release,
  so it is the slow path, not the normal one.

- Every root private half is **encrypted at rest** with `LICENSE_ROOT_PASSWORD`
  (scrypt → AES-256-GCM, per-key salt and nonce). Without that password the
  stack refuses to generate or use roots rather than storing signing keys in
  the clear: a database dump must not be a licence-minting kit. A private half
  leaves the stack in exactly one way — the export action, still encrypted,
  and only after the password is presented again.

  Supply your own root with `LICENSE_ROOT_PRIVATE_KEY` if you would rather keep
  it in a secret store than in `platform_db`. While it is set it signs
  everything, its private half is never written to the database, and activating
  a stored root is refused.
- Each registered app gets its **own** signing keypair, minted by
  `POST /api/v1/apps`. The root signs a certificate binding `app_id` to that
  public key.
- A licence is signed by the **app** key, and the certificate travels *inside*
  the licence string. Verifying is two Ed25519 checks and needs no network.

That is what keeps app onboarding a single call: a new app registers, the stack
mints its key and certificate against the existing root, and nobody opens the
Admin Dashboard. The root public key is the same for every app on the stack, so
it is set once in a build pipeline and never touched again.

Registration is **convergent**, and licensing follows that: an app that already
has a signing key **keeps** it. Re-minting would invalidate every licence
already issued under the old key, and an app calls `POST /api/v1/apps` on every
boot.

### The licence string

Four base64url segments, dot-separated — one opaque value that still fits in an
env var:

```
<certPayload>.<certSig>.<licPayload>.<licSig>
```

```jsonc
// certPayload — signed by the ROOT
{ "app_id": "myapp", "pubkey": "<base64 ed25519>",
  "issued_at": "…", "expires_at": "…" }

// licPayload — signed by the APP key named in the certificate
{ "app_id": "myapp", "holder_id": "550e8400-…", "holder": "ACME GmbH",
  "plan": "team", "issued_at": "…", "expires_at": "…", "grace_until": "…",
  "entitlements": { "max_custom_domains": 25 } }
```

Payloads are JSON, base64url with no padding. Signatures are raw 64-byte Ed25519
signatures over the **encoded** payload segment, also base64url. Public keys are
base64 of the raw 32 bytes — not PEM, not DER — so the value pastes into a
constant in any language.

What the app must check, in order, all of it mandatory:

1. Split into four; anything else is malformed.
2. `certSig` verifies over `certPayload` under **one of** the trusted roots.
3. The certificate is not expired.
4. `licSig` verifies over `licPayload` under `certPayload.pubkey`.
5. `licPayload.app_id` equals `certPayload.app_id` **and** equals the app's own
   id. A licence minted for another app on the same stack must not work — the
   same reasoning as the MCP audience check in
   [MCP authorization](mcp.md).

### Bake the root in as a list, not a constant

The value an app trusts must be *known to be the right one*. Fetch it over the
network and whoever controls the answer can mint a keypair, sign themselves a
perpetual licence and point the fetch at their own server; the check then asks
the attacker what the truth is. Browsers ship root CAs in the binary for the
same reason.

Ship **several** trusted roots, not one. A single baked constant turns a lost or
compromised root into "rebuild and redistribute every binary". With a list you
add a second root, honour both for a while, and retire the first. It costs
nothing now and cannot be added later without the very rebuild it exists to
avoid.

The stack hands you the list, not a value. Download it from the Admin
Dashboard — **Settings → Licensing Roots → Download all trusted public keys** —
or from
[`GET /api/v1/licensing/trusted-public-keys`](platform-api.md#get-apiv1licensingtrusted-public-keys).
[`GET /api/v1/licensing/root-public-key`](platform-api.md#get-apiv1licensingroot-public-key)
still answers with the active one alone, which is the value to log, not the
value to ship.

**One root at a time, when you need it.** Each row in **Settings → Licensing
Roots** has its own **Public key** button, which downloads just that root as
`license-root-<root_id>.pub` — the same page with `?root_id=<root_id>` on the
end:

```
/settings/license-root-public-key?root_id=3f2a…      one root
/settings/license-root-public-key                    all trusted roots
```

Both are plain text with commented headers naming the root id, its label and
its status, so a file that ends up in a build pipeline still says what it is.
Use the single-root download when you are adding one specific new root to an
app's trusted list and do not want to re-derive the whole file; use the full
list for a fresh build.

### Managing the roots at runtime

**Settings → Licensing Roots** in the Admin Dashboard lists every root and
offers four actions.

| Action | What it does |
|---|---|
| **Create** | One more root, inactive. Nobody trusts it until its public key ships in a release, so do not activate it before then. |
| **Activate** | Makes it the signer. New licences are signed with it from that moment; everything already issued keeps verifying, because an app trusts the whole list. |
| **Revoke** | Marks it unusable **for signing**. See below. |
| **Export** | Downloads its **encrypted** private key for backup. Re-prompts for `LICENSE_ROOT_PASSWORD`. |

> **Revoking is an issuing control, not a recall.** It stops a root signing new
> licences. It does **not** invalidate one licence already signed by it, and
> nothing can: those are verified offline, against the root list baked into a
> shipped binary, and there is nowhere to send a revocation. To stop a customer
> using the software you stop reissuing their licence and wait for the one they
> hold to expire. The active root cannot be revoked — activate another first,
> so the stack is never left unable to issue.

**Export re-prompts on purpose.** Being logged into the Admin Dashboard is not
authorisation to hand out the key that mints every licence this stack will ever
issue. The password you type is verified by opening the stored envelope with
it — the stack keeps no copy of it, so the key is the only thing it can be
checked against — and the file you get back is still encrypted. Store the file
and the password apart: together they are simply the signing key.

### Two dates, because one cannot warn

`expires_at` is the real end of the subscription period. `grace_until` is that
plus the grace period, configured per app and defaulting to three months.

Folding the grace into `expires_at` would leave an installation unable to tell
"valid" from "in grace for ten weeks", so the operator gets no warning and is
surprised at the end of it. With both, service can continue to `grace_until`
while the app says loudly, from `expires_at` onward, what is happening.

### What a plan is worth: entitlements

`entitlements` is an **object**, so a limit added later does not have to be
backfilled into every licence already in the field — a verifier that has never
heard of a key ignores it.

**Absent, empty, or zero all mean unlimited.** A plan with nothing configured
emits `{}`, and the stack never invents a number nobody chose: silently
restricting a customer is worse than not restricting one.

Configure the entitlements and the grace together, per app, in the `licensing`
block of the registration payload:

```json
{
  "app_id": "myapp",
  "display_name": "My App",
  "licensing": {
    "graceMonths": 3,
    "plans": {
      "team":     { "max_custom_domains": 25 },
      "business": { "max_custom_domains": 100 },
      "platform": {}
    }
  }
}
```

`plans` lists the plans that are **licensed at all**: a subscription to a
tier not listed there gets no licence and no licence mail. That matters for an
app that sells hosted tiers through PayGate too — a subscription to the hosted
service is not permission to self-host it. A listed plan with no counters
(`"platform": {}`) carries no entitlements, which means unlimited.
`graceMonths` overrides the stack-wide `LICENSE_GRACE_MONTHS`. Like the rest of
onboarding this is convergent: send the block again to change the numbers, and
the next licence issued carries them.

### When a licence is issued

Issuance follows the subscription. PayGate issues — or re-issues — whenever a
paid subscription for an app becomes or stays active:

| Webhook event | What happens |
|---|---|
| `subscription.created` | first licence, `expires_at` = period end |
| `subscription.updated` | re-issued: an upgrade changes the entitlements, a renewal moves the date |
| `payment.succeeded` (renewal) | re-issued against the new period end |

The free tier buys nothing, so it is never licensed; `cancelled` and `past_due`
stop producing licences, and the last one issued simply runs out. A subscription
with no period end is never licensed either — a licence with no expiry is a
perpetual one, and the stack will not mint one by accident.

A licence that is already out works offline to its end, so the term it was issued for
is not refunded when the customer buys a tier once and that ends the subscription: the
quote before the purchase says so, and the licence is withdrawn. When a German
consumer's one-month notice refunds the rest of a term, the licence is withdrawn too.

A licence that cannot be minted never fails the webhook. The payment succeeded;
turning that into a 500 the provider retries forever would be the worse
outcome. The failure is logged and the next event issues again.

### Delivery, and why fetching matters more

Each newly issued licence is emailed to the address on the customer's account.
That is how a customer gets their **first** one.

A licence that only ever arrives by email is useless to a running container: it
would keep the old key and lock the customer out at the very moment they
renewed. So an installation collects its own and applies it without a restart.

**The licence authenticates itself.** A customer running the software on their
own hardware is *not a registered app on this stack*. They have no app id, no
API key, and certainly not the platform admin key — that is the master
credential for the whole stack, it can act on every app here, and it must never
leave it. The one thing they hold is the licence we issued them, so that is the
credential:

- [`POST /api/v1/licenses/renew`](paygate-api.md#post-apiv1licensesrenew) — the customer
  route. The installation posts its current licence, expired or not, and gets
  the current one back.

An **expired** licence still works there, and must: a signature does not care
about expiry, and expiry is precisely the moment a renewal needs collecting. The
stack verifies the chain against its own roots, reads `holder_id` out of the
signed payload to find the subscription, checks it is still paid, and answers
with whatever licence is current. Replay buys nothing — whoever presents a
licence gets back the licence they already hold — and nothing about the holder
is disclosed beyond what the licence itself already says. The route is
rate-limited to 10 requests a minute per address; a legitimate installation
checks in daily.

For apps registered **on this stack**, which do hold an app API key, there is
also:

- [`GET /api/v1/{app_id}/users/{user_id}/license`](paygate-api.md#get-apiv1app_idusersuser_idlicense)
  — the same answer, authenticated like every other per-user admin route.
- [`POST /api/v1/{app_id}/users/{user_id}/license`](paygate-api.md#post-apiv1app_idusersuser_idlicense)
  — the operator issues one by hand (platform admin key only, always with an
  end, at most three years).

`delivered_at` on that response is `null` when the licence was issued but not
mailed — no relay configured, no address on the account, or a delivery failure.
The stack records that rather than claiming a delivery that did not happen.

### Configuration

**platform-api** — holds the root and the app keys, and signs:

| Variable | Default | Meaning |
|---|---|---|
| `LICENSE_ROOT_PASSWORD` | *(empty)* | **Required.** Encrypts every root private key at rest (scrypt → AES-256-GCM, per-key salt and nonce, all stored alongside the ciphertext). Unset, the stack refuses to generate or use roots rather than storing signing keys in the clear. |
| `LICENSE_ROOT_COUNT` | `10` | How many roots the first bootstrap generates, one of them active. **Bounded 1–100**; anything outside that range, or not an integer, fails config validation at startup rather than being clamped. Bootstrap is idempotent: a stack that already has roots generates none, whatever this says. |
| `LICENSE_ROOT_EXPORT_DIR` | *(empty)* | When set, each root is written there as an encrypted file at generation time, so the roots can be backed up without going near the database. Same ciphertext as the column; the password is never written. Point it at a **mounted** path or the files go away with the container. **Writing is best-effort** — see the warning under "Back up the roots". |
| `LICENSE_ROOT_PRIVATE_KEY` | *(empty)* | Optional escape hatch: an operator-supplied root, base64 of the raw 32 bytes. Set it and it wins over anything stored for signing, so the secret can live in a secret store; its private half is never written to `platform_db`, and activating a stored root from the Dashboard is refused while it is set. The public half is always derived, never configured — two values could disagree. |
| `LICENSE_CERT_LIFETIME_DAYS` | `3650` | How long an app's certificate is valid. It bounds every licence signed under it, so it is deliberately long: an expired certificate invalidates licences that are themselves still in date. |

**paygate** — decides what a licence says, and delivers it:

| Variable | Default | Meaning |
|---|---|---|
| `PLATFORM_API_URL` | `http://platform-api:3002` | Where signing happens. |
| `AUTH_GATEWAY_URL` | `http://auth-gateway:3000` | Used to resolve the holder's name and email. If it cannot be reached the licence is still issued, made out to the user id — an unnamed licence beats a missing one. |
| `LICENSE_GRACE_MONTHS` | `3` | Stack-wide default grace, overridden per app by `licensing.graceMonths`. |
| `MAIL_SMTP_*`, `MAIL_FROM`, `MAIL_FROM_NAME` | *(empty)* | The relay licence mail goes through, shared with the stack's other templates — see [Transactional email](email.md). |

Delivery itself is the catalogue's: a licence goes out as
`license.issued` the first time and `license.renewed` when it replaces one, and
`license.expiring` and `license.grace_ending` warn before each deadline, and
`license.bound_elsewhere` tells the holder that another installation presented a
bound licence, and `license.released` that its binding was moved to another installation (or released). All six are templated and overridable per app like every other mail — see
[Transactional email](email.md).

> **Licence mail is configured separately from Keycloak's.** The SMTP settings
> under **Settings → Email / SMTP** belong to the Keycloak realm and are used by
> Keycloak itself for password resets and address verification; a service cannot
> send through them, and they are configured with `KEYCLOAK_SMTP_*`.

### Adopting the schema on an existing cluster

`database/init-db.sql` creates the licensing tables, but it only
runs on a **fresh** cluster. A stack that is already up needs them applied by
hand — three tables, no data migration, nothing to backfill.

The same goes for a column added later. `subscriptions.detached_provider_subscription_id`
(the provider subscription an operator's plan change took a row off, kept so
an erasure can end it, [Hosted user surfaces](authentication.md#hosted-user-surfaces)) is in `init-db.sql` for a fresh cluster and is
added to a running one with:

```bash
docker compose exec -T postgres psql -U postgres -d paygate_db -c \
  "ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS detached_provider_subscription_id VARCHAR(255)"
```

Restart paygate afterwards. Until the column exists, every subscription read
in paygate fails — the ORM selects it by name.

The licensing tables:

```bash
docker compose exec -T postgres psql -U postgres -d paygate_db <<'SQL'
CREATE TABLE licenses (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id        VARCHAR(50) NOT NULL,
  user_id       UUID NOT NULL,
  holder        VARCHAR(255) NOT NULL,
  plan          VARCHAR(50) NOT NULL,
  license_key   TEXT NOT NULL,
  entitlements  JSONB NOT NULL DEFAULT '{}',
  issued_at     TIMESTAMPTZ NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  grace_until   TIMESTAMPTZ NOT NULL,
  delivered_to  VARCHAR(255),
  delivered_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_licenses_app_user UNIQUE (app_id, user_id)
);
CREATE INDEX idx_licenses_app_user ON licenses (app_id, user_id);
CREATE INDEX idx_licenses_expires  ON licenses (expires_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON licenses TO paygate_role;
SQL

docker compose exec -T postgres psql -U postgres -d platform_db <<'SQL'
CREATE TABLE license_roots (
  root_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  label           VARCHAR(100),
  public_key      TEXT NOT NULL,
  private_key_enc TEXT,
  source          VARCHAR(20) NOT NULL DEFAULT 'generated',
  active          BOOLEAN NOT NULL DEFAULT FALSE,
  exported_to     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at    TIMESTAMPTZ,
  retired_at      TIMESTAMPTZ,
  revoked_at      TIMESTAMPTZ
);
CREATE INDEX idx_license_roots_active ON license_roots (active);
CREATE INDEX idx_license_roots_revoked ON license_roots (revoked_at);
CREATE UNIQUE INDEX uq_license_roots_one_active ON license_roots (active) WHERE active;

CREATE TABLE app_license_keys (
  app_id       VARCHAR(50) PRIMARY KEY REFERENCES apps(app_id),
  root_id      UUID NOT NULL REFERENCES license_roots(root_id),
  public_key   TEXT NOT NULL,
  private_key_enc TEXT NOT NULL,   -- sealed exactly like a root key
  cert_payload TEXT NOT NULL,
  cert_sig     TEXT NOT NULL,
  issued_at    TIMESTAMPTZ NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
GRANT SELECT, INSERT, UPDATE, DELETE ON license_roots, app_license_keys TO platform_api_role;
SQL
```

Do **not** grant the two `platform_db` tables to `auth_gateway_role` or
`paygate_role`. They hold the private halves, and platform-api is the only
service that reads them — it signs on the others' behalf.

Restart platform-api afterwards; it generates the roots at startup and logs
their public keys. `LICENSE_ROOT_PASSWORD` must be set before that restart, or
it refuses to generate anything. Apps that registered before licensing existed have no signing key
yet: it is minted at their next `POST /api/v1/apps`, or at the first licence
issued for them, whichever comes first.

### Back up the roots — and the password, separately

> **Lose `LICENSE_ROOT_PASSWORD` and every root is lost**, and with it the
> ability to issue any licence a shipped binary will accept. Every existing
> licence keeps working — they verify offline and nothing has changed for them —
> but nothing new can ever be signed that those builds trust, and recovering
> means rebuilding and redistributing every app. The password needs a backup
> exactly as much as the keys do, and **not in the same place**: a backup
> holding both is the plaintext signing key with extra steps.

Three things to keep, and they are not interchangeable:

1. **The encrypted roots.** Rows in `platform_db`, so the database backup
   already covers them — see [Operations](operations.md#database-backup). Set
   `LICENSE_ROOT_EXPORT_DIR`, or use **Settings → Licensing Roots → Export
   key**, for a copy that does not depend on the database backup at all.

   > **`LICENSE_ROOT_EXPORT_DIR` is best-effort, not a guarantee. Verify it.**
   > If the directory cannot be created or the file cannot be written — a
   > read-only mount, a full disk, wrong ownership — the failure is **logged and
   > swallowed** (`Could not write the licence root backup file…`) and root
   > generation succeeds anyway. That is the right trade at generation time:
   > losing a root because a mount was read-only would be far worse than not
   > having the extra copy. But it means an operator who set the variable and
   > moved on may have no off-database copy at all and no sign of it.
   >
   > **Settings → Licensing Roots** shows the recorded path for each root in
   > the **Exported to** column; `Not recorded` means no file was written (or
   > the root predates the variable being set). The same value is
   > `exported_to` in `GET /api/v1/licensing/roots`. When it is blank and you
   > wanted a file, fix the mount and use **Export key** — that path reports its
   > failures to you instead of swallowing them.
   >
   > Check the file is really there:
   >
   > ```bash
   > docker compose exec platform-api ls -l /var/lib/saas-stack/license-roots
   > ```
2. **The password.** Somewhere else entirely — a password manager, a secret
   store, an envelope in a safe. Not beside the dump.
3. **The public key list.** Whatever you baked into your app builds. It is not
   a secret, but knowing which roots a shipped version trusts is what tells you
   whether you can activate a given root without a release.

If you set `LICENSE_ROOT_PRIVATE_KEY`, that root's private half is **not** in
the database backup at all, and whatever holds the value must be backed up
instead.

---
