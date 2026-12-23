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
  TAG=v1.2.2
  curl -fLo env.example "https://github.com/ittrail/saas-stack/releases/download/$TAG/env.example"
  comm -13 <(grep -oE '^[A-Z0-9_]+' .env | sort -u) \
           <(grep -oE '^#?[A-Z0-9_]+=' env.example | tr -d '#=' | sort -u)
  ```

  Most of them have a default and need nothing; the changelog names those that do.

## The update

```sh
cd /path/to/the/installation      # the folder with compose.yaml and .env
TAG=v1.2.2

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

## Updating Keycloak

Each release pins one Keycloak version by digest, the one it was tested with, and its
changelog section names it. A release never pins an older Keycloak than the release
before it.

Keycloak's own database migrations run when a newer Keycloak starts, and they are one-way.
Read Keycloak's upgrade notes for every version a release skips, and dump the databases
first.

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

After a Keycloak upgrade, the Auth Gateway converges its service account on its next
start. If administration calls return `401`, see
[Keycloak upgrades](operations.md#keycloak-upgrades).
