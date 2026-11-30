#!/usr/bin/env bash
# Do the oldest Docker Compose versions the docs name still read the stack's files?
#   DEPLOY_FLOOR  deploy/compose.yaml with an .env: what an installation runs
#                 (docs/install.md, docs/configuration.md, deploy/compose.yaml)
#   DEV_FLOOR     the development stack: docker-compose.yml with its overlays, which
#                 override services that file includes; 2.24.4 and 2.24.5 refuse
#                 that ("conflicts with imported resource") (docs/development.md,
#                 CONTRIBUTING.md, README.md, docs/configuration.md)
# Each version's Linux binary comes from the Compose release and must match its SHA-256
# before it runs. COMPOSE_FLOOR_BIN_<version, dots as underscores> names a binary to use
# instead, e.g. the Windows one.
# Usage: scripts/check-compose-floor.sh   (needs docker_compose_pkg_dev/.env; the example will do)
set -euo pipefail

DEPLOY_FLOOR=2.24.4
DEV_FLOOR=2.24.6
declare -A SHA256=(
  [2.24.4]=b506272a7f34ea056e36ba23e83593c491fd8419b0ed30ecacc42fe2eee8c964
  [2.24.6]=eca30ae32dc451f9e6d6c8ddce078a76f23b355c3ca0ab391d58f59e87c0d310
)

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fail() { echo "check-compose-floor: FAIL $*" >&2; exit 1; }

binary() {
  local v="$1" var="COMPOSE_FLOOR_BIN_${1//./_}" b
  if [ -n "${!var:-}" ]; then echo "${!var}"; return; fi
  b="$work/docker-compose-$v"
  curl -fsSL -o "$b" "https://github.com/docker/compose/releases/download/v$v/docker-compose-linux-x86_64"
  echo "${SHA256[$v]}  $b" | sha256sum -c --quiet - || fail "the Compose $v binary does not match its checksum"
  chmod +x "$b"
  echo "$b"
}

dc="$(binary "$DEPLOY_FLOOR")"
(cd "$root/deploy" && "$dc" --env-file env.example config --quiet) \
  || fail "Compose $DEPLOY_FLOOR cannot read deploy/compose.yaml"
echo "check-compose-floor: ok   Compose $DEPLOY_FLOOR reads deploy/compose.yaml"

dc="$(binary "$DEV_FLOOR")"
cd "$root/docker_compose_pkg_dev"
[ -f .env ] || fail "docker_compose_pkg_dev/.env is missing (cp .env.example .env)"
"$dc" -f docker-compose.yml -f compose.build.yaml -f docker-compose.local-http.yml config --quiet \
  || fail "Compose $DEV_FLOOR cannot read the development stack on a laptop"
"$dc" -f docker-compose.yml -f compose.build.yaml --profile gate config --quiet \
  || fail "Compose $DEV_FLOOR cannot read the development stack behind the gate"
echo "check-compose-floor: ok   Compose $DEV_FLOOR reads the development stack with its overlays"
