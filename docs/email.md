---
title: Transactional email
nav_order: 11
---

# Transactional email

The stack sends mail from **two separate systems**, and the split is
deliberate.

| | Sends | Configured with | Customised by |
|---|---|---|---|
| **PayGate's mailer** | Everything about money and licences — the nineteen templates below | `MAIL_SMTP_*` / `MAIL_FROM` on `paygate`, or **the app's own `email.smtp` block** | The templates directory, and each app's `email` block |
| **Keycloak itself** | Email verification, password reset, required actions, organisation invitations | `KEYCLOAK_SMTP_*` / `KEYCLOAK_MAIL_FROM` on `auth-gateway` | The `saas-stack` **email theme** |

Keycloak's messages stay Keycloak's on purpose. Each is one half of a flow that
owns its own token and its own expiry; taking them over would mean
reimplementing the password-reset flow and the security around it to gain
nothing but a shared template syntax. Both relays can point at the same server —
they are separate settings, not separate infrastructure.

### 17.1 The catalogue

Nineteen templates, each with an HTML part **and** a plain-text alternative.
Every one is sent by a real event or a real deadline; nothing here is sent on a
schedule for its own sake.

| Key | Sent when | Triggered by |
|---|---|---|
| `subscription.started` | a paid subscription becomes active | `subscription.created` webhook, tier ≠ `free` |
| `subscription.renewed` | a renewal is paid | `payment.succeeded` webhook carrying a `subscriptionId`, outside the initial-charge window |
| `subscription.upgraded` | moved to a higher tier | `subscription.updated` webhook where the tier changed and the new one costs more |
| `subscription.downgraded` | moved to a lower tier | the same event, where the new one costs less |
| `subscription.cancel_scheduled` | cancelled, still running to the period end | `subscription.updated` where `cancelAtPeriodEnd` became true |
| `subscription.ended` | the subscription actually stops | `subscription.cancelled` webhook |
| `payment.failed` | a charge failed and action is needed | `payment.failed` webhook |
| `trial.ending` | a trial is about to convert | the reminder sweep, `TRIAL_ENDING_DAYS` before the trial's period end |
| `credits.purchased` | a credit pack was bought | `payment.succeeded` webhook with `checkoutType: credits`, after the credits are granted |
| `license.issued` | a licence is issued for the first time | `LicenseService`, when no licence existed for that app/user |
| `license.renewed` | a renewed licence replaces the previous one | `LicenseService`, when one did |
| `license.expiring` | before `expires_at` | the reminder sweep, `LICENSE_EXPIRING_DAYS` before |
| `license.grace_ending` | before `grace_until`, the last warning | the reminder sweep, `LICENSE_GRACE_ENDING_DAYS` before |
| `license.bound_elsewhere` | another installation presented a bound licence | `LicenseService.renewFromLicense`, once per holder per day |
| `license.released` | the holder or the operator moved a licence to another installation (it names the target), or the operator released it without one | `LicenseService.release` |
| `subscription.renewal_upcoming` | a subscription is about to renew, so the customer can still cancel | the reminder sweep, 14 days before a yearly term ends and not at all for monthly ones unless the app declares otherwise (`billing.renewalReminder`) |
| `subscription.cancellation_received` | someone cancelled on the public cancellation page | `CancellationService`, at once, to the address that was typed. An address no account of the app has gets the stack's own fixed text, without the name and the reason that were typed and without the app's overrides, at most 3 times a day (100 a day for one app); the cancellation itself is always recorded and carried out |
| `purchase.lifetime` | a one-time purchase unlocked a plan for good | the payment webhook of that purchase |
| `subscription.changed` | a plan change was ordered on the order page | the order's confirmation, with the contract documents |

Three notes on the triggers, because each encodes a decision:

- **Upgrade or downgrade is established, not assumed.** The monthly price
  recorded in `billing_config` is the only ordering the stack holds. If neither
  tier has a price recorded, paygate logs the tier change and sends *nothing*
  rather than guessing: a customer told they were "upgraded" onto a cheaper plan
  trusts the next mail less.
- **The first charge is not a renewal.** A provider bills the first period the
  moment the subscription is created, and `subscription.started` has already
  said it better. A payment arriving within fifteen minutes of the subscription
  row being created is treated as that initial charge.
- **`license.issued` and `license.renewed` are the same code path.** Whether a
  licence already exists decides which of the two goes out, so a customer who
  has already installed a key is told to replace it rather than told "here is
  your key" a second time.

### 17.2 Two override layers

Resolution happens per app and per key, top to bottom, and the first layer that
renders cleanly wins:

1. **The app's `email` block**, declared in its registration payload.
2. **The stack defaults**, files in `MAIL_TEMPLATE_DIR` (`/app/mail-templates`
   in the image), overridable by mounting a directory over it.
3. **A built-in**, compiled into the service. It exists so that mounting an
   empty or broken directory over the defaults cannot stop a mail going out.

A layer that throws, or that renders an empty subject or an empty body part, is
discarded whole and the layer beneath it is used — **a template that fails to
render falls back rather than dropping the mail.** A customer not being told
their payment failed is worse than an ugly mail. Which layer actually produced
each message is recorded in `mail_deliveries.origin` (`app`, `defaults` or
`builtin`), so a silent fallback is still visible afterwards.

**Where you can actually see it.** There is no admin screen for it — be aware
of that before relying on it:

- the paygate log line `Transactional mail sent` carries `origin` alongside the
  template key, the app, the user and which transport was used. This is the
  practical way to watch it;
- the per-user GDPR export includes the whole `mail_deliveries` row, `origin`
  included — `POST /api/v1/apps/{app_id}/users/{user_id}/export` ([§ 10.4](platform-api.md#104-gdpr--user-data-export--deletion)),
  under `billing.mailDeliveries`;
- otherwise it is a query against `paygate_db`:
  `SELECT template_key, origin, count(*) FROM mail_deliveries WHERE app_id = 'myapp' GROUP BY 1, 2;`

`origin` is written on the successful update, so it is only ever set on a row
whose `status` is `sent`. `status` itself is only ever `claimed` or `sent`: a
send that **fails deletes its own row** ([§ 17.3](#173-sending-exactly-once)), so there is no failed-row
history in this table and no error column in it. Failures live in the paygate
log.

#### The stack defaults

`mail-templates/` in the repo, copied into the paygate image. Three files per
key plus two shared layouts:

```
mail-templates/
  _layout.html                     wraps every default HTML body
  _layout.txt                      wraps every default text body
  subscription.started.subject.txt
  subscription.started.html
  subscription.started.txt
  …                                 the same three for each of the nineteen
```

Change the wording with no rebuild by mounting over the directory:

```yaml
paygate:
  volumes:
    - ./mail-templates:/app/mail-templates:ro
```

Files are cached but re-checked every ten seconds, so an edit to a mounted
template takes effect without restarting the service.

<!-- {% raw %} -->
**The footer names the operator.** Both layouts end with who is sending, in
law — `{{legalName}}`, `{{legalAddressLines}}`, `{{legalEmail}}` — and the
`{{imprintUrl}}`, `{{privacyUrl}}` and `{{termsUrl}}` links, filled from
`BRAND_*` on paygate ([Legal pages](legal.md)), plus one line saying why the recipient is
getting the mail. An app that supplies its own `html` in an override gets
exactly the HTML it supplied and is responsible for its own footer.
<!-- {% endraw %} -->

#### Per-app overrides

The registration payload's `email` block, alongside `mcp` and `licensing`:

<!-- {% raw %} -->
```jsonc
{
  "app_id": "my-app",
  "display_name": "My App",
  "email": {
    "brandName": "My App",              // {{brandName}} in every template
    "supportEmail": "help@my-app.example.com",  // {{supportEmail}}
    "fromName": "My App",
    "replyTo": "support@my-app.example.com",
    "smtp": {                           // optional; see 17.2.1
      "host": "smtp.my-app.example.com",
      "port": 587,
      "secure": false,
      "user": "postmaster@my-app.example.com",
      "password": "…",                  // encrypted at rest, never readable back
      "from": "billing@my-app.example.com",
      "fromName": "My App Billing"
    },
    "templates": {
      "payment.failed": {
        "subject": "{{holderName}}, we couldn't take your payment"
        // html and text omitted -> inherited from the stack defaults
      }
    }
  }
}
```
<!-- {% endraw %} -->

An app that overrides **one key inherits the defaults for all the others**, and
an app that overrides only the subject of a key keeps the default bodies — so
customising one mail never leaves you with an HTML part and no text
alternative. Templates are inline strings, never URLs: mail must not depend on
fetching anything from a tenant at the moment it is sent.

#### The app's own mail server

Templates and the sender *name* were per app long before the transport was, and
that was half a feature. An app lives on its own domain. Mail claiming to come
from `my-app.example.com` but submitted through the platform's relay is not SPF-aligned
for `my-app.example.com`, and it carries no DKIM signature `my-app.example.com` publishes a key
for, so a receiving server sees a message that fails both checks: it lands in
spam, or — under a `p=reject` DMARC policy, which is the right policy — it is
refused at the door. Rewording the mail does not help if the mail never arrives.

So an app may declare the transport as well:

```jsonc
"email": {
  "smtp": {
    "host": "smtp.my-app.example.com",          // REQUIRED, 1-255 chars
    "from": "billing@my-app.example.com",       // REQUIRED, must PARSE AS AN EMAIL ADDRESS
    "port": 587,                        // optional, default 587
    "secure": false,                    // optional; true = implicit TLS (465)
    "user": "postmaster@my-app.example.com",    // omit for a relay needing no auth
    "password": "…",                    // omit with `user` for an open relay
    "fromName": "My App Billing"        // optional display name
  }
}
```

> **`host` and `from` are mandatory the moment the block is present, and `from`
> is validated as an email address.** The most common way to get a `400` here is
> to put a display name in `from`:
>
> ```jsonc
> "from": "My App Billing"                        // 400: not an email address
> "from": "My App Billing <billing@my-app.example.com>"   // 400: still not one
> "from": "billing@my-app.example.com", "fromName": "My App Billing"   // correct
> ```
>
> `from` is the address; `fromName` is the name shown beside it. Everything else
> in the block is optional and has the default shown above. A validation failure
> names the field — `email.smtp.from` — and nothing is stored.

Five things this decides, each on purpose:

- **`from` becomes the app's.** Not just the display name — the address. With
  its own server the app owns the address too, and that is the entire point:
  the whole message, envelope included, is now something the app's own domain
  vouches for. Without an `smtp` block `from` stays the stack's `MAIL_FROM`
  and only `fromName` is the app's, exactly as before.
- **`smtp` has three states, and omitting it is not the same as clearing it.**
  An app that has never declared one keeps using the stack's relay and the
  stack's from-address; this is additive, and every existing app keeps behaving
  as it did. An app that *has* declared one and then sends an `email` block
  **without** `smtp` keeps the transport it already had — the block is sticky,
  on the same principle as the password inside it. To go back to the stack
  relay, declare it away explicitly:

  ```jsonc
  "email": { "smtp": null }     // deliberate: this app returns to the stack relay
  ```

  This exception is necessary because `mergeAppConfig` otherwise performs a
  **top-level** merge: a declared `email` block replaces the stored one. The
  same top-level rule applies to `billing`, `auth`, `gdpr`, `licensing`, `theme`
  and `mcp`: when you declare one of those blocks, supply its complete intended
  value.
- **The password is encrypted at rest.** It is a live credential to a
  third-party mail server, so it is sealed with the same scrypt → AES-256-GCM
  envelope the licence signing roots use ([Offline licence issuance](licensing.md)) before it reaches the database.
  A database dump must not hand over the ability to send mail as somebody else.
  See below for the variable that seals it.
- **It is never disclosed.** Not by `GET /api/v1/apps/{app_id}`, not by the app
  list, not by the admin portal, not in a log line. Host, port, user and `from`
  *are* shown — an operator has to be able to see which server an app sends
  through to debug it — and the password reads back as `"__redacted__"`.
  Sending that marker back (as a read-modify-write of the app record does)
  keeps the stored password rather than overwriting it; sending a real one
  replaces it; omitting `smtp.password` on a re-registration keeps it too, so
  an app that converges on every boot need not carry the secret in its
  declaration at all after the first time. The stored password is kept for the
  server and login it was given for: a declaration with another `host`, `port`,
  `user` or `secure`, or with a new `requireTls: false`, has to bring the password
  and is a `400` without it. One without a `user` drops it.
- **A failing app transport does NOT fall back to the stack's.** If the app's
  server refuses the message, or its stored password will not open, the mail
  **fails**. It is not re-sent through the stack's relay, because that would do
  precisely the thing this feature exists to prevent — submit mail from the
  app's address through a server not authorised for its domain — and would push
  one tenant's mail through shared infrastructure. The delivery claim in
  `mail_deliveries` is released, so the next webhook retry or reminder sweep
  tries the app's own server again, and the log line names the app and the host
  that failed.

**The app is responsible for its own SPF, DKIM and DMARC.** The stack submits
to the server the app named and nothing more; it publishes no DNS and signs
nothing on the app's behalf. If `billing@my-app.example.com` is to be deliverable,
`my-app.example.com` needs an SPF record authorising that server, a DKIM key the server
signs with, and a DMARC record. Getting this wrong is *worse* than not
declaring an `smtp` block at all, because a domain with a strict DMARC policy
and a misconfigured sender has its mail rejected rather than merely filtered.

**Keycloak's mail stays the stack's, and that is correct.** Email verification,
password reset, required actions and organisation invitations are each one half
of a flow that owns its own token and its own expiry, and they are sent by
Keycloak itself from the realm's SMTP settings (`KEYCLOAK_SMTP_*`) — the
`email.smtp` block does not touch them and must not. A user resetting a
password is being authenticated *by the stack*, at the stack's own login
screen, so the mail that carries that link is honestly the stack's. Do not
"fix" this by routing Keycloak's mail through a tenant's relay: it would hand
every tenant the ability to intercept a password-reset token for accounts on
the shared realm.

##### Sealing the password

| Variable | On | |
|---|---|---|
| `SECRET_ENCRYPTION_PASSWORD` | `platform-api`, `paygate` | Seals at-rest secrets that are not licence **signing keys** — today, app SMTP passwords. Both services must see the **same** value: platform-api writes with it and paygate reads with it. |
| `LICENSE_ROOT_PASSWORD` | both | Seals every licence signing key: the roots *and* the per-app keys minted under them. |

The two **fall back to each other in both directions**, so setting either one
alone gives a working stack. `LICENSE_ROOT_PASSWORD` wins for signing keys and
`SECRET_ENCRYPTION_PASSWORD` wins for everything else, which is what setting
both gets you: the two kinds of secret under separate passwords.

With **neither** set, an app declaring an SMTP password is **refused** with a
400 naming the variable, rather than having its mail credential written to the
database in the clear. An app declaring an `smtp` block with no password (a
relay that needs no authentication) works either way.

**The server has to have a public address.** A host that is, or resolves to, an
address in a private network is refused when the mail is sent, and the log says
so. Set `APP_SMTP_ALLOW_PRIVATE=true` on paygate if your apps share a relay in the
internal network.

If paygate cannot open a stored password — the two services disagree, or the
value was rotated — that app's mail **fails** and says so in the log. It does
not fall back to the stack's relay, for the reason above.

#### How fast a mail change lands

Three caches sit between "the app record changed" and "the next mail is
different", with three different lifetimes. Knowing which one you are waiting
for is the difference between a two-minute fix and an afternoon.

| Cache | TTL | What it holds | Cleared by |
|---|---|---|---|
| Template files | **10 s** | The files under `MAIL_TEMPLATE_DIR` | Nothing — re-checked on read |
| App context | **30 s** | The app row's `email` block: brand name, support address, reply-to, the template overrides | `POST /internal/apps/{app_id}/mail/invalidate` |
| App transport | **300 s** | The built `Mailer`, with the app's SMTP password already unsealed | the same call |

The transport cache is the long one, and deliberately: unsealing a password is
an scrypt derivation, which is far too slow to redo for every mail. It is also
the one that matters when something is wrong, because a **corrected SMTP
password does not take effect until it is dropped**.

`POST /internal/apps/{app_id}/mail/invalidate` on paygate (platform admin key,
empty body, answers `204`) drops both app caches at once:

```bash
curl -X POST http://paygate:3001/internal/apps/myapp/mail/invalidate \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}"
```

It is named `/internal/...` because it is a service-to-service route rather than
part of the app-facing API — it takes the **platform admin key**, never an app's
`ssk_` key. The name is not a network control: `paygate.saas-stack.<domain>`
routes the whole service, this path included, so it is reachable from wherever
paygate's host is, and the admin key is what actually guards it. Treat it as an
operator endpoint and keep that key off the public internet.

You rarely need to call it yourself: platform-api calls it after every
`POST /api/v1/apps` and every `PATCH /api/v1/apps/{app_id}`, which covers every
supported way of changing an app's mail settings. Call it by hand when the app
record was changed some other way, or when you want the change **now** rather
than within the TTL. A failure to reach paygate is logged and swallowed on
purpose (`Could not tell paygate to drop its cached mail transport…`) — the TTL
underneath means a missed invalidation heals itself, and failing a registration
because a cache hint did not land would be the wrong trade.

So: if you fixed a password and mail is still failing, wait 300 s or call the
route. If mail is going out with the old brand name, wait 30 s or call the
route. If a mounted template edit has not appeared, wait 10 s.

#### Template syntax

A deliberately small mustache subset. Nothing evaluates, nothing includes a
file, nothing reaches outside the variables it was given — templates are
operator- and tenant-supplied, and a template language with a runtime is a
remote code execution waiting for a careless mount.

A list cannot be opened inside itself, and a template that repeats or writes far
more than a mail holds is given up: the stack's own wording goes out instead, and
the log says why.

<!-- {% raw %} -->
| | |
|---|---|
| `{{name}}` | the value, HTML-escaped in the HTML part |
| `{{&name}}` | the value, raw |
| `{{#name}}…{{/name}}` | shown when truthy; iterates when it is an array |
| `{{^name}}…{{/name}}` | shown when it is not |

Available in every template: `brandName`, `appName`, `appId`, `holderName`,
`email`, `supportEmail`, `portalUrl`, `year`. Per template, additionally:
`planName`, `previousPlanName`, `billingCycle`, `periodEnd`, `amount`,
`paidAmount`, `currency`, `attemptedAt`, `daysRemaining`, `credits`
(`{{#credits}}{{amount}} {{name}}{{/credits}}`), `licenseKey`, `expiresAt`,
`graceUntil`. Every date also exists as `…Iso` (`{{periodEndIso}}`) for
anything machine-shaped.
<!-- {% endraw %} -->

### 17.3 Sending exactly once

`mail_deliveries` in `paygate_db` is claimed **before** the SMTP conversation,
unique on `(app_id, user_id, template_key, dedupe_key)`. A webhook the provider
retries re-runs the handler and mails nothing; the hourly reminder sweep sees
the same expiry every hour and warns about it once. A send that fails deletes
its own claim, so a relay that was down for a minute does not permanently
suppress the mail.

The dedupe key is whatever makes "the same mail" the same: the provider's event
id for a subscription event, the *charge* for a renewal or a credit purchase
(two provider events for one logical payment must produce one receipt), and the
deadline itself for a reminder.

### 17.4 Environment variables

On **paygate**:

| Variable | Default | |
|---|---|---|
| `MAIL_SMTP_HOST` | *(empty)* | **Empty means nothing is sent.** The events still happen; the customer is simply never told. Logged as a warning at startup. |
| `MAIL_SMTP_PORT` | `587` | |
| `MAIL_SMTP_SECURE` | `false` | `true` for implicit TLS (465). Otherwise STARTTLS is **required**: a relay that does not offer it is refused before any credential or mail is on the wire. |
| `MAIL_SMTP_REQUIRE_TLS` | `true` | `false` lifts that for a relay on a trusted network — MailHog on a laptop. An app's own relay says the same with `email.smtp.requireTls: false`. Never `false` for a relay reached across the internet: what an on-path attacker gets from opportunistic STARTTLS is the `AUTH LOGIN` credential and every message. |
| `MAIL_SMTP_USER` / `MAIL_SMTP_PASSWORD` | *(empty)* | Omit for a relay that needs no authentication. |
| `APP_SMTP_ALLOW_PRIVATE` | `false` | The mail server an **app** declares has to have a public address. `true` also allows one in the stack's own network, for every app. The stack's own relay (`MAIL_SMTP_HOST`) may stand anywhere. |
| `MAIL_FROM` | *(empty)* | Required, with `MAIL_SMTP_HOST`, for anything to be sent. |
| `MAIL_FROM_NAME` | `BRAND_NAME` | |
| `BRAND_NAME` | `SaaS Stack` | <!-- {% raw %} -->`{{brandName}}`<!-- {% endraw %} --> for an app that declares none of its own. |
| `MAIL_TEMPLATE_DIR` | `/app/mail-templates` | Mount over it to change the wording without a rebuild. |
| `MAIL_REMINDER_INTERVAL_MINUTES` | `60` | The deadline sweep, which is also the retention sweep below. `0` disables both — set that on every replica but one. |
| `WEBHOOK_PAYLOAD_RETENTION_DAYS` | `30` | After this many days a provider webhook payload — the customer's name, e-mail and billing address, which nothing reads once the event is processed — is replaced by a marker, and so is the matching `financial_transactions.provider_data` blob. The event id, type, status and the accounting fields stay. GDPR Art. 5(1)(e). |
| `TRIAL_ENDING_DAYS` | `3` | |
| `LICENSE_EXPIRING_DAYS` | `14` | |
| `LICENSE_GRACE_ENDING_DAYS` | `7` | |
| `SECRET_ENCRYPTION_PASSWORD` | *(empty)* | Opens an app's own SMTP password, sealed by platform-api with the same envelope. Falls back to `LICENSE_ROOT_PASSWORD`. It must match what platform-api sealed with, or that app's mail fails — it is never sent through the stack relay instead. |

On **auth-gateway**, for the mail Keycloak sends itself:

| Variable | Default | |
|---|---|---|
| `KEYCLOAK_SMTP_HOST` | *(empty)* | **Empty means password reset and email verification send nothing at all**, and log nothing either. |
| `KEYCLOAK_SMTP_PORT` | `587` | |
| `KEYCLOAK_SMTP_ENCRYPTION` | `starttls` | `none`, `starttls` or `ssl`. |
| `KEYCLOAK_SMTP_USER` / `KEYCLOAK_SMTP_PASSWORD` | *(empty)* | |
| `KEYCLOAK_MAIL_FROM` | *(empty)* | Required, with the host. |
| `KEYCLOAK_MAIL_FROM_NAME` | *(empty)* | |
| `KEYCLOAK_MAIL_REPLY_TO` | *(empty)* | |

The gateway writes these onto the realm when it converges it, and **fills in
only — it never overwrites**. An operator who has since set SMTP through the
Admin Dashboard (Settings → SMTP) keeps their settings.

The gateway also sends one mail of its own through this relay: the MCP client
capacity alert to `MCP_DCR_ALERT_EMAIL` ([MCP authorization](mcp.md), *Keeping the client register
bounded*). `ssl` is implicit TLS; `starttls` is **required** there, not
opportunistic; `none` is for a relay on a trusted network, such as MailHog.

### 17.5 The Keycloak email theme

`keycloak/themes/saas-stack/email/`, beside the existing
`login` and `account` themes, and set as `emailTheme: 'saas-stack'` in the same
place `loginTheme` is — `ownedRealmSettings()`, which applies to the **shared
realm only** ([Operator pages and policy](authentication.md#operator-pages-and-policy)). It reaches Keycloak the same way the login theme does,
through the `keycloak-theme` volume that `stack-files` fills from the release
([Configuration](configuration.md#release-files)), so all three travel together.
A theme of your own gets a name of its own. Mount it beside `saas-stack` in
`compose.override.yaml` and name it in `.env` as `KEYCLOAK_THEME`; the auth-gateway
then sets it as the shared realm's login, email and account theme, and leaves the
realm alone if Keycloak does not have a theme of that name. Each of its theme types
can inherit from the shipped one (`parent=saas-stack` in its `theme.properties`) and
carry only the templates and resources it changes:

```yaml
services:
  keycloak:
    volumes:
      - ./my-theme:/opt/keycloak/themes/my-theme:ro
```

```sh
# .env
KEYCLOAK_THEME=my-theme
```

`docker compose up -d` recreates Keycloak with the mount and the auth-gateway with
the setting. A theme of your own does not follow the releases: compare what it
overrides with the shipped theme after every update.

It inherits from Keycloak's own theme (`parent=keycloak`) and overrides exactly
one file: `html/template.ftl`, the layout macro every HTML mail wraps itself in.
That brands password reset, email verification, required actions, organisation
invitations and anything a later Keycloak version adds, without copying a single
message body — so an upgrade that improves the wording of a reset mail keeps its
new wording and still looks like the login screen.

To reword a subject or a body, add the keys you want to
`messages/messages_<locale>.properties`; everything you do not list still comes
from Keycloak, so the theme never has to be kept in sync with an upgrade.
`messages/messages_en.properties` already does this for two subject lines as a
worked example.

**The plain-text alternatives** carry the same legal footer — the operator's
name, address and e-mail, the imprint and the privacy notice — as the HTML
part, so a client that shows the text part (a strict mailbox, a screen
reader) also sees who is sending. Keycloak's base theme has no layout macro
for text mails; each is a bare message, so there is nothing to override once.
Every text template Keycloak 26.7 ships is therefore copied into `text/`
**verbatim** with one line appended, `<#include "legal-footer.ftl">`, and
`text/legal-footer.ftl` renders the footer from the same theme properties
`html/template.ftl` reads. The message bodies still come from Keycloak's
`messages`, so a reworded reset mail keeps its new wording; a text template a
**later** Keycloak adds is not in the copied list and carries no footer until
it is copied the same way (compare `text/` against the new image's
`theme/base/email/text/`). `npm run test:admin-users` sends a real
password-reset mail and reads both parts back from MailHog.

### 17.6 Running the mail tests

The mailer is hand-rolled SMTP, so "it compiles" is not evidence that a relay
accepts what it writes. The end-to-end test drives it against a real MailHog and
a real Postgres built from the real `init-db.sql`:

```bash
npm run test:mail
```

It brings up `docker_compose_mail_test/docker-compose.yml` (MailHog and
Postgres, on their own compose project and unusual ports so they cannot collide
with a running dev stack), drives the **real** paygate webhook handler and the
**real** reminder sweep, reads the delivered messages back over MailHog's JSON
API, and tears everything down again. There are **two** MailHogs: one is the
stack's relay, the other stands in for an app's own mail server, because "this
app's mail goes to its own server and not to the stack's" is a claim about
which server a message reaches and cannot be checked with one. The checks:

- each of the nineteen arrived, is `multipart/alternative` with exactly one
  text part and one HTML part, both non-empty, with a non-empty subject and no
  <!-- {% raw %} -->`{{placeholder}}`<!-- {% endraw %} --> left unrendered;
- an app-declared override won on the key that declared one, rendered with the
  same variables as any other template;
- the parts that app did *not* override still came from the stack defaults, and
  its `brandName` reached a template it did not override at all;
- a repeated webhook event mails once, and a second reminder sweep does not warn
  twice;
- **a licence for a holder the stack cannot resolve is still issued.** paygate
  can only mail a user auth-gateway will tell it about, and auth-gateway 404s
  for a user who does not carry the `app_access_<appId>` attribute — an account
  created outside the app, or adopted into it by hand. The test pins what
  happens then, because it is a state a live stack reaches: the licence is
  minted, made out to the user id, written to `licenses` with `delivered_at`
  NULL, and nothing is mailed. It is recoverable from
  `GET /api/v1/:appId/users/:userId/license`, and a warning says so in the log.
  A customer who paid must never end up with no licence because nobody could be
  emailed.
- **an app declaring its own `smtp` has its mail delivered to its own server**
  and not to the stack's, with the app's address in `From` rather than the
  stack's `MAIL_FROM`;
- an app declaring **no** `smtp` block still goes to the stack's relay, so the
  default did not move;
- **a broken app transport delivers nothing, anywhere.** The app in that
  scenario points at a port nothing listens on. Neither MailHog receives the
  message — the stack's relay is not tried as a fallback — and the delivery
  claim is released, so a retry is still possible rather than the mail being
  permanently suppressed;
- the declared password is stored as a sealed envelope and appears nowhere in
  the app record, `GET /api/v1/apps/{app_id}` or the app list; reading the
  redacted record and writing it straight back keeps the stored password intact
  and the transport working;
- declaring an SMTP password with no encryption password configured is refused,
  with a message naming the variable to set.

Useful while working on templates:

```bash
# Leave MailHog and Postgres up afterwards, and read the mail by eye
KEEP_MAIL_STACK=1 npm run test:mail   # then open http://localhost:18080

# Run against something already up instead of managing containers
MAILHOG_API=http://localhost:18080 \
PGURL_PAYGATE=postgresql://... PGURL_PLATFORM=postgresql://... \
  npx tsx scripts/mail-e2e-test.ts
```

The dev stack in `docker_compose_pkg_dev` also ships a MailHog container, on the
usual ports, catching **both** mail systems — paygate's nineteen templates and
Keycloak's verification and password-reset mail. Point them at it in `.env`
(`MAIL_SMTP_HOST=mailhog`, `KEYCLOAK_SMTP_HOST=mailhog`, as
`.env.example` does) and read everything the stack sends at
<http://localhost:8025>, without a relay and without mailing a customer.

### 17.7 Running the checkout test

Everything else here can be exercised by calling an API. The one thing that
cannot is the only path a paying customer ever walks: **Stripe's hosted
checkout page**. It is Stripe's HTML, not ours, so the only honest way to cover
it is to open it in a browser and type a card into it.

```bash
npx playwright install chromium   # once
npm run test:checkout
```

It drives a headless Chromium against a **real Stripe TEST-mode account** and
the running dev stack, and asserts the whole chain that a payment sets off:

1. auth-gateway mints a real Keycloak user with a full profile and, in
   shared-realm mode, the `app_access_<appId>` attribute — without which
   paygate could not resolve the licence holder ([§ 17.6](#176-running-the-mail-tests));
2. paygate turns the **tier name** `pro` into a real `cs_test_…` Checkout
   Session;
3. **the browser pays** — `4242 4242 4242 4242` — and must land on
   `success_url`;
4. the events Stripe really emitted are read back from the Stripe API and
   POSTed to paygate with a valid `Stripe-Signature`; the same event with a
   bad signature must be refused;
5. paygate holds an `active` subscription with a real `current_period_end`;
6. a licence was issued for that user, with the plan's declared entitlements
   and an expiry that matches the paid period, and it **verifies** — with the
   stack's own `verifyLicense` against the roots from
   `GET /api/v1/licensing/trusted-public-keys`. It must also be refused when
   checked against another app id, and under a root the stack never issued;
7. `subscription.started` and `license.issued` are in MailHog, multipart, both
   parts non-empty;
8. and the same flow with `4000 0000 0000 0002` is **declined**: the browser
   never reaches `success_url`, Stripe says so, and the customer is left on the
   free tier with no provider subscription and no licence.

Twenty-nine checks, about ninety seconds, non-zero exit on any failure.

> **Stripe cannot deliver webhooks to localhost**, and this repo does not
> depend on the Stripe CLI. Step 4 is therefore the one hop the test performs
> itself — it fetches Stripe's own event payloads and signs them with
> `STRIPE_WEBHOOK_SECRET`. Paygate's verification is the real one; only
> Stripe's network delivery is out of scope.

It reads `PLATFORM_ADMIN_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and
`BASE_DOMAIN` from the environment, falling back to
`docker_compose_pkg_dev/.env`, so a running dev stack needs no further setup.
Useful knobs:

```bash
HEADED=1 npm run test:checkout               # watch the browser pay
SKIP_DECLINE=1 npm run test:checkout         # success path only (~30s faster)
KEEP_CHECKOUT_ARTIFACTS=1 npm run test:checkout   # do not cancel the test subscription
CHECKOUT_APP_ID=myapp CHECKOUT_TIER=studio CHECKOUT_INTERVAL=annual \
  npm run test:checkout                      # another app, tier or interval
```

Each run creates a Keycloak user and a Stripe test customer, and cancels the
Stripe subscription again on the way out unless `KEEP_CHECKOUT_ARTIFACTS` is
set. Nothing is charged: every object lives in the Stripe **test** account.

### 17.8 Running the plan-page test

```bash
npm run test:plan-page
```

The end-to-end proof of the [hosted plan page](authentication.md#hosted-user-surfaces).
It asserts nothing about an API it does not also assert through a browser: a
real user signs in on Keycloak's own login page, finds the app on the hub,
follows **Manage plan**, and from that page buys a plan on Stripe's hosted
checkout, upgrades, pauses, resumes, cancels, un-cancels and opens the payment
method. Thirty-six checks, about two minutes.

What it is really guarding:

- **One subscription after an upgrade.** Asserted at Stripe, not against the
  stack's own idea of what it did — that the upgrade *changed* the existing
  subscription rather than starting a second one beside it, on the new tier's
  price, under the same subscription id.
- **The renewal date is on the page.** The suite checks `currentPeriodEnd`
  from `/subscription` is visible before a customer decides to cancel.
- **The page is the app's, not the stack's.** The test sets a distinctive
  theme on the app and reads back what the browser actually painted — ground
  colour, primary colour, logo, favicon, display name, title.
- **The catalogue follows the app.** Plans in the declared order, and the
  emphasis on the plan the app marked `featured` — the test deliberately marks
  a tier that is *not* called `pro`, which is the only way to tell "the app
  decided" from "the key happened to match".
- **The payment method really leaves for the provider**, landing on
  `billing.stripe.com`.

Knobs:

```bash
HEADED=1 npm run test:plan-page                    # watch it
PLAN_PAGE_APP_ID=myapp PLAN_PAGE_LOW_TIER=pro PLAN_PAGE_HIGH_TIER=studio   npm run test:plan-page                           # another app or pair of tiers
KEEP_PLAN_PAGE_ARTIFACTS=1 npm run test:plan-page  # leave the fixtures in place
```

It restores what it touched: the Stripe subscriptions are cancelled, the
fixture user deleted, and the app's theme, hub visibility and billing
declaration put back as they were.

---
