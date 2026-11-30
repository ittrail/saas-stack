#!/usr/bin/env bash
# Does the gateway image hand out exactly the Keycloak theme and the database scripts of
# this tree?
#
#   bash scripts/check-stack-files.sh <gateway image>
#
# Runs the image's `stack-files /out` into three fresh named volumes and compares every
# file, by path and sha256, with keycloak/themes/saas-stack, database/migrations and
# database/init-db.sql; every file must be mode 644 and every folder 755. Then it puts a
# stale file into the theme volume, runs `stack-files` a second time and checks that the
# file is gone, the way an update must drop what a release no longer ships.
#
# Exit 0: the image matches the tree. Exit 1: it does not, or stack-files failed.
set -euo pipefail
# Git Bash on Windows would turn /out and /v into Windows paths before docker sees them.
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

image="${1:?usage: check-stack-files.sh <gateway image>}"
id="stack-files-check-$$"
theme="$id-theme" migrations="$id-migrations" init="$id-init"

cleanup() { docker volume rm -f "$theme" "$migrations" "$init" > /dev/null 2>&1 || true; }
trap cleanup EXIT

fail() { echo "check-stack-files: $*" >&2; exit 1; }

hand_out() {
  docker run --rm --network none \
    -v "$theme:/out/theme" -v "$migrations:/out/migrations" -v "$init:/out/init" \
    "$image" stack-files /out
}

# `<sha256>  ./<path>` per file, sorted, of a volume, read with the image's own tools.
volume_listing() {
  docker run --rm --network none -v "$1:/v:ro" --entrypoint sh "$image" -c \
    'cd /v && find . -type f | sort | while read -r f; do sha256sum "$f"; done'
}

# The modes in a volume that are not 644 for a file or 755 for a folder.
volume_odd_modes() {
  docker run --rm --network none -v "$1:/v:ro" --entrypoint sh "$image" -c \
    'cd /v && { find . -type f ! -perm 644; find . -type d ! -perm 755; }'
}

# The same for a folder of this tree. Git Bash's sha256sum marks every file as binary with
# a `*` before its name; that mark is dropped so that both listings read alike.
tree_listing() {
  (cd "$1" && find . -type f | sort | while read -r f; do sha256sum "$f"; done) | sed 's/ [*]\./  ./'
}

hand_out || fail "stack-files failed in $image"

tmp="$(mktemp -d)"
trap 'cleanup; rm -rf "$tmp"' EXIT
mkdir -p "$tmp/init"
cp database/init-db.sql "$tmp/init/"

for pair in "$theme:keycloak/themes/saas-stack" "$migrations:database/migrations" "$init:$tmp/init"; do
  volume="${pair%%:*}" source="${pair#*:}"
  if ! diff <(volume_listing "$volume") <(tree_listing "$source") > "$tmp/diff"; then
    head -n 20 "$tmp/diff" >&2
    fail "the volume ${volume#"$id-"} differs from $source (< image, > tree)"
  fi
  odd="$(volume_odd_modes "$volume")"
  [ -z "$odd" ] || fail "modes other than 644/755 in ${volume#"$id-"}: $odd"
done

docker run --rm --network none -v "$theme:/v" --entrypoint sh "$image" -c 'echo stale > /v/stale.txt' \
  || fail "the theme volume is not writable for the image's user"
hand_out > /dev/null || fail "stack-files failed on volumes that already exist"
if volume_listing "$theme" | grep 'stale.txt' > /dev/null; then
  fail "a file the release does not ship survived the second run"
fi

echo "check-stack-files: $image hands out the tree's theme, migrations and init-db.sql"
