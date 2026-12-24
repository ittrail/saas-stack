---
title: Upgrading
nav_order: 3
---

# Upgrading

## The rules

1. **The four images move together.** auth-gateway, paygate, platform-api and
   admin-portal carry the same version, and only the four of one release are tested
   together. An update replaces `compose.yaml` with the new release's file, which names all
   four by digest. Never change one image line by hand, and never edit `compose.yaml`;
   changes of your own belong in `compose.override.yaml`.
2. **Dump the databases before every update.** A release can bring a database migration,
   which `db-migrate` applies on its first start, and a newer Keycloak, whose own database
   migrations are one-way. The release's section in the changelog says when it brings
   either.
3. **Going back over a migration or a Keycloak upgrade means restoring that dump.** For a
   release without either, putting the old `compose.yaml` back is enough.

## Before the update

- Read the sections of
  [`CHANGELOG.md`](https://github.com/ittrail/saas-stack/blob/main/CHANGELOG.md) for every
  version between yours and the new one. They name new required settings, migrations and
  the Keycloak version. A service without a required setting does not start, and its log
  names what is missing.
- Compare the new release's `env.example` with your `.env`. This lists the settings the
  new example names that your `.env` does not set:

  ```sh
  TAG=v1.3.0
  curl -fLo env.example "https://github.com/ittrail/saas-stack/releases/download/$TAG/env.example"
  comm -13 <(grep -oE '^[A-Z0-9_]+' .env | sort -u) \
           <(grep -oE '^#?[A-Z0-9_]+=' env.example | tr -d '#=' | sort -u)
  ```

  Most of them have a default and need nothing; the changelog names those that do.

## The update

```sh
cd /path/to/the/installation      # the folder with compose.yaml and .env
TAG=v1.3.0

# 1. dump the databases; --clean makes the dump restorable over an existing cluster
docker compose exec -T postgres pg_dumpall -U saasstack --clean --if-exists \
  | gzip > "saas-stack-before-$TAG-$(date +%F).sql.gz"

# 2. keep the old compose.yaml, fetch the new one
cp compose.yaml "compose.yaml.before-$TAG"
curl -fLo compose.yaml "https://github.com/ittrail/saas-stack/releases/download/$TAG/compose.yaml"

# 3. pull and start
docker compose pull
docker compose up -d
```

Use the `POSTGRES_USER` of your `.env` in place of `saasstack`.

What `up -d` does:

- **The Auth Gateway comes first**, before Keycloak: Keycloak's sign-in endpoint sits behind a
  question Traefik asks the gateway ([why](#the-order-of-the-auth-gateway-and-keycloak)).
- **`stack-files`** runs again, from the new auth-gateway image, and replaces the Keycloak
  theme, `init-db.sql` and the migrations in their volumes with the new release's.
- **`db-migrate`** applies the migrations. They are idempotent; a release without a new
  one changes nothing. PayGate waits for it, and a failed migration keeps PayGate down
  (`docker compose logs db-migrate`).
- **Keycloak is recreated.** Its label `saas-stack.theme-from` names the release's
  auth-gateway image, so it changes with every release, and Compose recreates the
  container. Keycloak starts after `stack-files` has finished and serves the new theme.
  New sign-ins pause until Keycloak is healthy again, usually a minute or two; persistent
  sessions survive.
- The four services are recreated with their new images, and the third-party services
  only when the release pins a new version of them.

## After the update

- `docker compose ps -a` shows every service as `healthy`, and `stack-files` and
  `db-migrate` as exited with code 0:

  ```sh
  docker compose ps -a
  docker compose logs stack-files db-migrate
  ```

- The aggregated health answers `status: "healthy"`:

  ```sh
  curl -H "Authorization: Bearer $PLATFORM_ADMIN_KEY" \
    "https://platform.saas-stack.${BASE_DOMAIN}/api/v1/health"
  ```

- A sign-in in the browser works, and the sign-in page shows your logo and the app themes
  you expect. A browser can keep a theme file for a while; check in a private window.

## Going back

**To a release before client metadata documents** (v1.2.2 or older) from one that has them,
take their policy out of the realm first, while the newer release is still running. The older
Auth Gateway does not know the policy, and its Keycloak answers every sign-in with an error
while it is there:

```sh
# in .env: MCP_CIMD_ENABLED=false
docker compose up -d auth-gateway
docker compose logs auth-gateway | grep "taken out of the realm"
```

Go on once that line is there. If `MCP_CIMD_ENABLED` has been `false` since the first start of
the newer release, the policy was never written: there is no line, and nothing to wait for. If you
have gone back without this step, [this repairs it](#the-order-of-the-auth-gateway-and-keycloak).

When no release between the two brought a migration or a newer Keycloak:

```sh
cp "compose.yaml.before-$TAG" compose.yaml
docker compose up -d
```

Otherwise, restore the dump from before the update. Everything changed in the databases
since then is lost: sign-ups, consent records, subscriptions, credits and licences issued
in between. Payments the provider took in between stay at the provider; reconcile them
afterwards.

```sh
docker compose stop
cp "compose.yaml.before-$TAG" compose.yaml
docker compose up -d postgres
gunzip -c saas-stack-before-$TAG-*.sql.gz \
  | docker compose exec -T postgres psql -U saasstack -d postgres -q
docker compose up -d
```

`psql` reports `current user cannot be dropped` and `role "saasstack" already exists`; both
are expected, because the dump also holds the user that restores it.

**From v1.3.0 to v1.2.2**, the migrations are no obstacle: 007 to 010 only add to the databases or
correct values, and the services of v1.2.2 run on them. If losing what was written since the dump is
worse, take the first way after the step above. Before you update to v1.3.0 again, restore the dump:
007 and 008 correct old values only once, and would leave alone what v1.2.2 wrote in between.

## Updating Keycloak

Each release pins one Keycloak version by digest, the one it was tested with, and its
changelog section names it. A release never pins an older Keycloak than the release
before it.

Keycloak's own database migrations run when a newer Keycloak starts, and they are one-way.
Read Keycloak's upgrade notes for every version a release skips, and dump the databases
first.

Keycloak does not support an older version on a database a newer one has used, so the way
back is the dump. Between 26.8.2 and 26.8.4 we have tried it all the same: 26.8.2 starts on a
database that 26.8.4 has used, with a warning in its log, and people sign in as before. Use
that only when losing what was written since the dump is worse.

When Keycloak publishes a security release before the stack's next release, you can run it
early with `KEYCLOAK_IMAGE` in `.env`:

```sh
KEYCLOAK_IMAGE=quay.io/keycloak/keycloak:<version>@sha256:<digest>
```

Take the digest from `docker buildx imagetools inspect quay.io/keycloak/keycloak:<version>`
and stay within the same minor version, which the stack's theme and realm settings are
tested against. **Remove the line again** with the stack release that pins that version or
a newer one, so that the installation follows the releases again. `KEYCLOAK_IMAGE` can also
name an image of your own built on the pinned one, for example with a provider added; the
theme still comes from the release.

### The order of the Auth Gateway and Keycloak

Compose replaces the Auth Gateway first and then Keycloak, also with
`docker compose up -d keycloak`: Keycloak's container depends on the gateway's. That is the
order the two need, because Traefik asks the gateway before every sign-in to Keycloak
([Client ID Metadata Documents](mcp.md#client-id-metadata-documents)), and it is as soon as
Keycloak's container carries that rule. There is nothing to start a second time: the gateway
waits for Keycloak, sets the realm up as soon as it answers, and looks every 30 seconds
whether the realm's client policy for those documents fits the Keycloak that is running.

That matters because **a Keycloak without the `cimd` feature that finds this policy in the
realm answers every sign-in of every app with an error.** The gateway takes the policy out
within half a minute when it meets such a Keycloak: an older one in `KEYCLOAK_IMAGE`, or an image
of your own built without the feature. An image of your own that runs with
`start --optimized` needs `--feature-cimd=enabled` in its `kc.sh build` for the feature.
**A gateway from before the feature knows nothing of the policy**; going back to one is
the one case that needs a step of yours ([Going back](#going-back)).

If every sign-in fails already, and Keycloak logs `client-id-uri not found`, start the Auth
Gateway of a release that has the feature: it repairs the realm by itself. Where you cannot,
this takes the policy out. It needs only the Auth Gateway's image, of any release, and a
Keycloak that is up; your own client policies stay:

```sh
docker compose run --rm --no-deps -T auth-gateway node --input-type=module -e '
  const { KEYCLOAK_BASE_URL: kc, SHARED_REALM_NAME: realm, KEYCLOAK_SVC_CLIENT_ID: id, KEYCLOAK_SVC_CLIENT_SECRET: secret } = process.env;
  const call = async (path, init) => {
    const res = await fetch(kc + path, init);
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res;
  };
  const { access_token: token } = await (await call("/realms/master/protocol/openid-connect/token", {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
  })).json();
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  for (const kind of ["policies", "profiles"]) {
    const path = `/admin/realms/${realm}/client-policies/${kind}`;
    const list = (await (await call(path, { headers })).json())[kind];
    const kept = list.filter((entry) => entry.name !== "mcp-cimd");
    await call(path, { method: "PUT", headers, body: JSON.stringify({ [kind]: kept }) });
    console.log(`${kind}: ${list.length - kept.length} taken out, ${kept.length} kept`);
  }'
```

### After a Keycloak upgrade

After a Keycloak upgrade, the Auth Gateway converges its service account on its next
start. If administration calls return `401`, see
[Keycloak upgrades](operations.md#keycloak-upgrades).
