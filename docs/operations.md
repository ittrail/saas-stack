---
title: Operations
nav_order: 14
---

# Operations

## What to back up

A database dump alone is not a complete restore. Back up three independent things:

| What | Where | In `pg_dumpall`? |
|---|---|---|
| Users, app records, subscriptions, credits, consent records and encrypted licence keys | `keycloak_db`, `paygate_db`, `platform_db` | Yes |
| `LICENSE_ROOT_PASSWORD`, `SECRET_ENCRYPTION_PASSWORD`, `PLATFORM_ADMIN_KEY`, provider credentials and SMTP secrets | Deployment secret store | No |
| Encrypted licence-root export files, when `LICENSE_ROOT_EXPORT_DIR` is enabled | `license_roots` Docker volume | No |

Also retain the list of root **public** keys embedded in each shipped application. Public
keys are not secret, but the list tells you which roots an existing build trusts.

Keep passwords and provider credentials separate from database dumps. A backup containing
both the encrypted roots and their password defeats the encryption at rest.

### Database backup

Adjust the container and Postgres user names to your deployment:

```sh
docker compose exec -T postgres \
  pg_dumpall -U saasstack --clean --if-exists | gzip > "/backups/saas-stack-$(date +%Y%m%d).sql.gz"
```

`--clean --if-exists` makes the dump restorable over an existing cluster: it drops and
recreates each database and role before restoring it ([Going back](upgrading.md#going-back)
shows the restore).

Schedule this daily, copy it to another failure domain, encrypt it and monitor both backup
success and restore tests.

### Licence-root export backup

When `LICENSE_ROOT_EXPORT_DIR=/var/lib/saas-stack/license-roots` is configured, verify
that the mounted volume actually contains the encrypted exports:

```sh
docker compose exec platform-api ls -l /var/lib/saas-stack/license-roots
```

Copy the volume on the database-backup schedule, from the installation folder:

```sh
docker compose exec -T platform-api tar czf - -C /var/lib/saas-stack/license-roots . \
  > "/backups/license-roots-$(date +%Y%m%d).tar.gz"
```

The command reads the volume through the container that mounts it, so it does not depend on
the volume's name, which follows the Compose project (`COMPOSE_PROJECT_NAME`, or else the
folder's name). Check that the archive lists the exports (`tar -tzf`).
`docker compose down -v` destroys the volume.

If file export is unavailable, use **Settings → Licensing Roots → Export key** or
`POST /api/v1/licensing/roots/{root_id}/export`. The exported value is ciphertext and does
not include `LICENSE_ROOT_PASSWORD`.

## Restore

Restore into an empty, controlled environment first:

1. Restore the databases with `psql` from the dump.
2. Restore the exact `LICENSE_ROOT_PASSWORD` used to seal the roots. Restore
   `SECRET_ENCRYPTION_PASSWORD` and any operator-supplied `LICENSE_ROOT_PRIVATE_KEY` too.
3. Restore the licence-root export volume if it is part of your recovery procedure.
4. Start the stack and verify that the stored keys can be opened **before** accepting
   customers.

```sh
curl -fsS "https://platform.saas-stack.${BASE_DOMAIN}/api/v1/licensing/roots" \
  -H "Authorization: Bearer ${PLATFORM_ADMIN_KEY}" | jq .key_access
```

`key_access.status: "ok"` means the password can open the stored roots. `unreadable`
means it cannot; the existence of root rows alone proves nothing. Do not generate new
roots as a shortcut around a failed restore.

If roots and their password are genuinely lost, existing offline licences continue to
verify until their signed expiry, but new licences trusted by those application builds
cannot be issued. Recovery then requires a new root, new application builds containing its
public key, and re-issuing customer licences.

## Updates

An update replaces `compose.yaml` with the new release's file; [Upgrading](upgrading.md)
describes the steps, the checks afterwards and the way back. Back up all three databases
and the licence secrets first.

The one-shot `db-migrate` service applies the idempotent SQL files that the release's
auth-gateway image carries (`database/migrations/` in the repository) at every start.
PayGate waits for it. A failed migration keeps PayGate down; inspect it directly:

```sh
docker compose logs db-migrate
```

Do not rely on `init-db.sql` to alter an existing cluster: Postgres executes that file only
when initializing a fresh data directory. Schema changes belong in a new migration, with
idempotent statements and grants for the service role.

### Keycloak upgrades

Read Keycloak's upgrade notes for every skipped version and back up `keycloak_db`; its
database migrations are one-way. The Auth Gateway converges the service account when it
starts, which it does before Keycloak in every `docker compose up -d` that brings a new
release; after a Keycloak upgrade on its own, restart the gateway, then the portal.

The service account needs the `kc-admin-api` client scope. If administration calls return
`401`, check that scope on `KEYCLOAK_SVC_CLIENT_ID` and restart the gateway with the
bootstrap administrator available for provisioning. Routine runtime calls use the service
account, not the master administrator.

### Auth Gateway restarts

Traefik asks the Auth Gateway before every sign-in to Keycloak, the admin portal's and the
account console's included, so while its container is down no sign-in starts. People who are
signed in, token refreshes and API calls do not notice. The gateway answers that question
before it does anything else, so sign-ins that go straight to Keycloak come back first. Those
that begin at the gateway, which is where apps and the admin portal send people, wait until it
has set the realm up and Traefik sees it healthy.

Measured with `docker compose restart auth-gateway` and with a recreated container, three times
each on a developer machine: **1 to 5 seconds** without sign-ins at Keycloak, **7 to 8 seconds**
at the gateway. Traefik answers `500`, `502` or `404` in that time, and trying again is enough.
`docker compose pull` before an update keeps the download out of it.

### Login-theme changes

The shipped theme comes with the release: `stack-files` copies it from the auth-gateway
image into the `keycloak-theme` volume on every start, and Keycloak mounts that volume
read-only. Because Keycloak's label `saas-stack.theme-from` names the release's
auth-gateway image, an update recreates Keycloak, and it starts with the new theme. Keycloak
mounts `data/tmp` as `tmpfs`, so recreating the container also clears its gzipped resource
cache. Never put files into the volume: the next start replaces its content. A theme of your
own is a theme with its own name, mounted beside `saas-stack` and named in `KEYCLOAK_THEME`
([The Keycloak email theme](email.md#175-the-keycloak-email-theme)); in the
development stack, the theme is mounted straight from the checkout, and a restart of
Keycloak picks up an edit.

Browsers can cache a theme resource under the same resource version for up to 30 days.
Per-app visual changes belong in `theme.customCss`, which is delivered through the branding
endpoint rather than as a cached theme resource. Verify the rendered page, not just the
file inside the container.

Restarting Keycloak interrupts new sign-ins briefly; persistent realm sessions are not
intended to be erased by an ordinary restart.

## Suspending a user

Suspension is the operator's response to abuse; deletion is a data-subject request and
serves a different purpose. A disabled identity cannot simply sign in through a social
provider and receive a fresh account while its federated link remains.

Use the user directory's **Suspend** action, or:

```text
POST /api/v1/users/<user-id>/suspend
Authorization: Bearer <PLATFORM_ADMIN_KEY>
Content-Type: application/json

{"actor":"operator@example.com","reason":"Terms violation"}
```

The platform:

1. disables the Keycloak account;
2. records suspension time, actor and reason in the operator-only namespace;
3. ends realm sessions and revokes offline tokens and consent;
4. calls the optional `gdpr.suspendUserUrl` of every app with a signed notification, also where
   the account shows no membership of the app.

The response lists per-app outcomes. The Keycloak suspension remains in effect even if an
app webhook fails; retrying the suspension retries the notifications. Applications must
end their own sessions/tokens and take the person's content offline where required.

Super-administrator accounts, the configured bootstrap super-admin and the actor's own
account cannot be suspended through this route. A suspended identity cannot be re-enabled
by an ordinary app-key enable call. Reinstatement is an explicit operator action and sends
`suspended: false` to the same webhooks. The account cannot be deleted while it is suspended,
neither by the person nor by accident: an erasure that is meant has to
[say so](platform-api.md#post-apiv1appsapp_idusersuser_iddelete).

See [GDPR integration](gdpr.md#suspend-user-endpoint-optional) for the payload and
signature contract.

## Troubleshooting

| Symptom | What to check |
|---|---|
| A service refuses to start | `docker compose logs <service>`; unset required variables, `CHANGE_ME` placeholders, provider mode and operator identity |
| `db-migrate` fails | The migration SQL and database ownership/grants; PayGate intentionally waits for a successful migration |
| Keycloak is unhealthy | Postgres readiness and credentials, realm database ownership, hostname settings and `docker compose logs keycloak` |
| Every sign-in fails with an error, and Keycloak logs `client-id-uri not found` | Keycloak runs without its `cimd` feature while the realm still has the policy for it. An Auth Gateway that knows the policy takes it out within half a minute; without one, [Upgrading](upgrading.md#the-order-of-the-auth-gateway-and-keycloak) has the command |
| A sign-in ends in `400 invalid_request` before the login page | The authorization request is not written the way OAuth clients write one; the page and `docker compose logs auth-gateway` say what is wrong with it ([MCP authorization](mcp.md#client-id-metadata-documents)) |
| Sign-ins do not start at all, with `5xx` from Traefik | The Auth Gateway is down: Traefik asks it before a request reaches the authorization endpoint |
| An MCP client is refused before the login page | `docker compose logs auth-gateway` names the reason; a client metadata document that is not listed goes into `MCP_CIMD_CLIENT_IDS` ([MCP authorization](mcp.md#client-id-metadata-documents)) |
| Sign-in succeeds but no consent page appears | Discovery must use the Auth Gateway, with `AUTH_GATEWAY_PUBLIC_URL`, `SHARED_REALM_NAME` and both platform-terms values configured |
| Token exchange reports `consent_required` | Complete the interactive flow through gateway discovery and send the code exchange to the gateway |
| `app_access_<appId>` is absent in the first token | Membership is stamped after the code exchange; obtain a subsequent token and do not gate first login on this claim |
| API returns `401` | API-key environment and revocation, `X-User-Token` where required, JWT issuer, expiry, signature and authorized party |
| Webhook deliveries fail | Public HTTPS URL, signing secret, provider API version, subscribed events and PayGate logs |
| Payment succeeded but credits are absent | Webhook processing is asynchronous; inspect delivery status and the transaction/webhook records before retrying a checkout |
| Stripe subscription events do not resolve | The endpoint must use Stripe API `2025-03-31.basil` or later; see [Configuration](configuration.md) |
| GDPR webhook is refused | Public resolved address, no redirect, exact raw-body HMAC verification and idempotent `200`/`204` responses |
| Mail is not sent | Both PayGate and Keycloak have separate SMTP configuration; verify relay TLS and the app-specific relay override |
| Relay refuses mail before authentication | A non-secure connection must offer STARTTLS unless the explicit trusted-network opt-out is set |
| Login shows the wrong theme | App client id/referrer, stored app theme, Keycloak resource cache and whether per-tenant realm mode is in use |
| Social login loops or returns the wrong account | Exact broker callback URL and the provider's account-chooser setting |
| Logout returns to a signed-in session | Use realm RP-initiated logout and an allowed post-logout redirect URI, not only an app-cookie delete |

For endpoint-level details, use the [Platform API](platform-api.md),
[Auth Gateway API](auth-gateway-api.md) and [PayGate API](paygate-api.md) references.
