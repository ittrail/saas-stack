#!/usr/bin/env bash
# The release workflow's steps, end to end, against a registry on this machine instead of
# ghcr.io: what .github/workflows/release.yml does for a tag, without a tag and without
# publishing anything.
#
#   bash scripts/release-dry-run.sh
#
# It starts a registry on localhost:5000 (REGISTRY_PORT picks another port) and a buildx
# builder on the host network, then runs .github/scripts/release.sh with
# IMAGE_PREFIX=localhost:<port>/saas-stack for linux/amd64 only:
#
#   check v1.2.0 passes, check v1.2.1 fails (no such version anywhere), check v1.2.0-rc.1
#   passes; then build, start, push, notes and assets for v1.2.0-rc.1.
#
# and asserts that the asset compose.yaml parses with the asset env.example, names each of
# the four images with a digest, gives Keycloak's saas-stack.theme-from exactly the
# stack-files image, and that the notes carry the changelog's section for 1.2.0.
#
# Needs a Linux machine (CI runs it) with bash, git, jq, openssl and docker with buildx.
# Exit 0: the release would work. Exit 1: it would not.
set -euo pipefail
cd "$(dirname "$0")/.."

REGISTRY_IMAGE='registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373'
TAG=v1.2.0-rc.1
VERSION=1.2.0
NAMES=(auth-gateway paygate platform-api admin-portal)

fail() { echo "release-dry-run: FAIL $*" >&2; exit 1; }
ok() { echo "release-dry-run: ok   $*"; }

work="$(mktemp -d)"
registry="saas-stack-dry-run-registry-$$"
port="${REGISTRY_PORT:-5000}"
export WORK="$work/release"
export IMAGE_PREFIX="localhost:$port/saas-stack"
export PLATFORMS=linux/amd64
export SOURCE=https://github.com/ittrail/saas-stack
export BUILDX_BUILDER="saas-stack-dry-run-$$"
export GITHUB_OUTPUT="$work/outputs"
cleanup() {
  docker rm -f "$registry" > /dev/null 2>&1 || true
  docker buildx rm "$BUILDX_BUILDER" > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

docker run -d --name "$registry" -p "127.0.0.1:$port:5000" "$REGISTRY_IMAGE" > /dev/null
docker buildx create --name "$BUILDX_BUILDER" --driver docker-container --driver-opt network=host --bootstrap > /dev/null
release() { bash .github/scripts/release.sh "$@"; }

release check v1.2.0 || fail "check v1.2.0 refused the version this tree carries"
if release check v1.2.1 2> /dev/null; then fail "check v1.2.1 passed, although nothing carries 1.2.1"; fi
release check "$TAG" || fail "check $TAG refused"
ok "check: v1.2.0 and $TAG pass, v1.2.1 is refused"

release build "$TAG"
release start
: > "$GITHUB_OUTPUT"
release push "$TAG"
refs=()
for name in "${NAMES[@]}"; do
  ref="$(grep -E "^$name=" "$GITHUB_OUTPUT" | cut -d= -f2-)"
  [[ "$ref" == "$IMAGE_PREFIX/$name:$TAG@sha256:"* ]] || fail "push wrote no reference with a digest for $name ($ref)"
  refs+=("$ref")
done
ok "build, start and push: four references with digests"

release notes "$TAG" "${refs[@]}" > "$work/notes.md"
first_line="$(awk -v h="## $VERSION" 'on && /[^[:space:]]/ { print; exit } $0 == h { on = 1 }' CHANGELOG.md)"
grep -qF -- "$first_line" "$work/notes.md" || fail "the notes do not carry the section ## $VERSION of CHANGELOG.md"
for ref in "${refs[@]}"; do grep -qF "$ref" "$work/notes.md" || fail "the notes do not name $ref"; done
ok "notes: the changelog's section and the four references"

release assets "$TAG" "${refs[@]}"
assets="$WORK/assets"
docker compose -f "$assets/compose.yaml" --env-file "$assets/env.example" config -q || fail "the asset compose.yaml does not parse"
config="$(docker compose -f "$assets/compose.yaml" --env-file "$assets/env.example" config --format json)"
for i in "${!NAMES[@]}"; do
  have="$(jq -r --arg s "${NAMES[$i]}" '.services[$s].image' <<< "$config")"
  [ "$have" = "${refs[$i]}" ] || fail "the asset names ${NAMES[$i]} as $have, not ${refs[$i]}"
done
stack_files="$(jq -r '.services["stack-files"].image' <<< "$config")"
theme_from="$(jq -r '.services.keycloak.labels["saas-stack.theme-from"]' <<< "$config")"
[ "$stack_files" = "${refs[0]}" ] || fail "stack-files runs $stack_files, not the gateway image ${refs[0]}"
[ "$theme_from" = "$stack_files" ] || fail "Keycloak's saas-stack.theme-from is $theme_from, not the stack-files image $stack_files"
ok "assets: compose.yaml parses, every image of ours has its digest, theme-from equals stack-files"

echo "release-dry-run: the release of $TAG works end to end"
