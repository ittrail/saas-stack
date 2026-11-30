#!/bin/sh
# stack-files <out>: hand the files of this release that other containers need to the
# volumes mounted under <out> (deploy/compose.yaml, service stack-files):
#
#   <out>/theme       the Keycloak theme saas-stack (Keycloak mounts it read-only)
#   <out>/migrations  the idempotent SQL migrations (the db-migrate job applies them)
#   <out>/init        init-db.sql, which Postgres runs once on a fresh data directory
#
# Each folder is emptied first, so a file an earlier release shipped and this one does not
# is gone afterwards. Files end up 644 and folders 755, readable by the users Keycloak and
# Postgres run as. Exit 1, naming the folder, when one is missing or not writable.
set -eu

out="${1:?usage: stack-files <out>}"
src=/opt/saas-stack

copy() {
  dest="$out/$1"
  if [ ! -d "$dest" ] || [ ! -w "$dest" ]; then
    echo "stack-files: $dest is missing or not writable" >&2
    exit 1
  fi
  find "$dest" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  cp -R "$2/." "$dest/"
  find "$dest" -type d -exec chmod 0755 {} +
  find "$dest" -type f -exec chmod 0644 {} +
  find "$dest" -type f | wc -l | tr -d ' '
}

theme="$(copy theme "$src/keycloak-themes/saas-stack")"
migrations="$(copy migrations "$src/migrations")"
init="$(copy init "$src/init")"
echo "stack-files: theme $theme files, migrations $migrations files, init $init files"
