#!/usr/bin/env bash
# The steps of .github/workflows/release.yml, one per call. The workflow stays a list of
# steps, and each step can be tried on a development machine against a registry of your own
# (scripts/release-dry-run.sh does exactly that).
#
#   release.sh check <tag>   the tag is v<x.y.z> or v<x.y.z>-rc.<n>; the root and the four
#                            services carry the version <x.y.z>; CHANGELOG.md has a section
#                            "## <x.y.z>" that names the Keycloak deploy/compose.yaml pins;
#                            deploy/compose.yaml names our four images, and Keycloak's label
#                            saas-stack.theme-from, as :v<x.y.z>; and that Keycloak is not
#                            older than the one pinned at the previous tag
#   release.sh build <tag>   the four images for every platform, each one loaded into the
#                            local Docker as release-check/<name>:<architecture>
#   release.sh start         each of those started with no settings: it must stop on its own
#                            within 120 s, with an exit code other than 0, naming
#                            PLATFORM_ADMIN_KEY
#   release.sh push <tag>    the four images for all platforms, pushed as
#                            $IMAGE_PREFIX/<name>:<tag> and under no other tag; then asks the
#                            registry whether it holds exactly what `start` ran
#   release.sh notes <tag> <reference>...
#                            the text of the release, on standard output: the section of the
#                            changelog, then the four references as lines of a compose file
#   release.sh assets <tag> <reference>...
#                            $WORK/assets/compose.yaml (deploy/compose.yaml with each of our
#                            images named by its pushed reference and digest) and
#                            $WORK/assets/env.example
#
# The references are <image>:<tag>@sha256:<digest>, one per image, in the order
# auth-gateway, paygate, platform-api, admin-portal; `push` prints them.
#
# Environment:
#   IMAGE_PREFIX    where the images go, without a trailing slash (default
#                   ghcr.io/ittrail/saas-stack); the image of <name> is $IMAGE_PREFIX/<name>
#   SOURCE          address of the repository, for the label `source` (build, push)
#   WORK            folder for what one step hands to the next (default $RUNNER_TEMP/release)
#   PLATFORMS       default "linux/amd64 linux/arm64"
#   BUILDX_BUILDER  read by docker itself: the builder. It must build every platform and be
#                   able to push (driver docker-container). Starting the image of another
#                   platform needs QEMU on the machine.
#
# Needs bash, git, jq and docker with buildx. The label `revision` is the commit that is
# checked out, so run it from a clean checkout. A release of -rc.<n> carries the full tag
# (v1.2.0-rc.1) as tag and as label `version`, never the plain version's.
set -euo pipefail
cd "$(dirname "$0")/../.."

NAMES=(auth-gateway paygate platform-api admin-portal)
read -r -a PLATFORM_LIST <<< "${PLATFORMS:-linux/amd64 linux/arm64}"
WORK="${WORK:-${RUNNER_TEMP:-/tmp}/release}"
IMAGE_PREFIX="${IMAGE_PREFIX:-ghcr.io/ittrail/saas-stack}"
# The names deploy/compose.yaml carries in the repository; `assets` replaces them.
COMPOSE=deploy/compose.yaml
NAMED=ghcr.io/ittrail/saas-stack

die() {
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::error::$*"; else echo "release: $*" >&2; fi
  exit 1
}

# <tag> -> <x.y.z>; fails when the tag has another shape
version_of() {
  local number='(0|[1-9][0-9]*)'
  [[ "$1" =~ ^v($number\.$number\.$number)(-rc\.$number)?$ ]] || return 1
  echo "${BASH_REMATCH[1]}"
}

# <x.y.z> -> the text under the heading "## <x.y.z>" of CHANGELOG.md, up to the next "## "
changelog_section() {
  awk -v heading="## $1" '
    on && /^## / { exit }
    on { print }
    $0 == heading || index($0, heading " ") == 1 { on = 1 }
  ' CHANGELOG.md | sed -e '/[^[:space:]]/,$!d'
}

# <compose text on standard input> -> the Keycloak version its default image pins
keycloak_of() {
  grep -oE 'quay\.io/keycloak/keycloak:[0-9]+\.[0-9]+\.[0-9]+' | head -1 | sed 's/.*://'
}

dockerfile_of() {
  case "$1" in
    admin-portal) echo admin-portal/Dockerfile ;;
    *) echo "services/$1/Dockerfile" ;;
  esac
}

manifest_of() {
  case "$1" in
    admin-portal) echo admin-portal/package.json ;;
    *) echo "services/$1/package.json" ;;
  esac
}

# linux/arm64 -> arm64
arch_of() {
  local arch="${1#*/}"
  echo "${arch//\//-}"
}

# <name> <tag> <further arguments of `docker buildx build`...>
# Everything that decides what is in the image is here and nowhere else, so that the build
# for one platform and the build that pushes produce the same image from the same cache.
build_image() {
  local name="$1" tag="$2"
  shift 2
  docker buildx build \
    --file "$(dockerfile_of "$name")" \
    --provenance=false --sbom=false \
    --label "org.opencontainers.image.title=saas-stack-$name" \
    --label "org.opencontainers.image.version=$tag" \
    --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
    --label "org.opencontainers.image.source=${SOURCE:?SOURCE is not set}" \
    --label "org.opencontainers.image.licenses=MIT" \
    "$@" .
}

# <version> -> nothing, or dies: deploy/compose.yaml names each of our images, and only
# them, as $NAMED/<name>:v<version>, and Keycloak's label saas-stack.theme-from as the
# gateway's
compose_names_version() {
  local version="$1" name ref
  while read -r ref; do
    [ -n "$ref" ] || continue
    name="${ref#"$NAMED/"}"
    name="${name%%:*}"
    [[ " ${NAMES[*]} " == *" $name "* ]] || die "$COMPOSE names $ref, which is not one of our images"
    [ "$ref" = "$NAMED/$name:v$version" ] || die "$COMPOSE names $ref; the version $version needs $NAMED/$name:v$version"
  done < <(grep -oE "${NAMED//./\\.}/[a-z0-9-]+:[^\"'[:space:]]*" "$COMPOSE")
  for name in "${NAMES[@]}"; do
    grep -qE "^[[:space:]]+image: ${NAMED//./\\.}/$name:v${version//./\\.}\$" "$COMPOSE" \
      || die "$COMPOSE has no service with the image $NAMED/$name:v$version"
  done
  grep -qF "\"saas-stack.theme-from=$NAMED/auth-gateway:v$version\"" "$COMPOSE" \
    || die "$COMPOSE does not give Keycloak the label saas-stack.theme-from=$NAMED/auth-gateway:v$version"
}

cmd_check() {
  local tag="${1:?usage: release.sh check <tag>}" version name have text keycloak previous before
  version="$(version_of "$tag")" || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  for file in package.json $(for name in "${NAMES[@]}"; do manifest_of "$name"; done); do
    have="$(jq -r .version "$file")"
    [ "$have" = "$version" ] || die "$file carries the version $have; the tag $tag needs $version"
  done
  text="$(changelog_section "$version")"
  [ -n "$text" ] || die "CHANGELOG.md has no section \"## $version\" with text in it"
  keycloak="$(keycloak_of < "$COMPOSE")"
  [ -n "$keycloak" ] || die "$COMPOSE pins no quay.io/keycloak/keycloak:<x.y.z>"
  grep -qF "Keycloak $keycloak" <<< "$text" \
    || die "the section \"## $version\" of CHANGELOG.md does not name Keycloak $keycloak, which $COMPOSE pins"
  compose_names_version "$version"
  # The tag before this one, if there is one. A Keycloak that went back would have to read a
  # database a newer Keycloak already migrated.
  previous=""
  if git rev-parse -q --verify 'HEAD^{commit}' > /dev/null && git rev-parse -q --verify 'HEAD^' > /dev/null; then
    previous="$(git describe --tags --abbrev=0 --match 'v*' 'HEAD^' 2> /dev/null || true)"
  fi
  if [ -n "$previous" ] && before="$(git show "$previous:$COMPOSE" 2> /dev/null | keycloak_of)" && [ -n "$before" ]; then
    [ "$(printf '%s\n%s\n' "$before" "$keycloak" | sort -V | head -1)" = "$before" ] \
      || die "$COMPOSE pins Keycloak $keycloak, older than $before at $previous"
    echo "release: Keycloak $keycloak is not older than $before at $previous"
  fi
  echo "release: $tag is version $version; the root and the four services carry it; CHANGELOG.md has its section and names Keycloak $keycloak; $COMPOSE names v$version"
}

cmd_build() {
  local tag="${1:?usage: release.sh build <tag>}" name platform arch
  version_of "$tag" > /dev/null || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  for name in "${NAMES[@]}"; do
    for platform in "${PLATFORM_LIST[@]}"; do
      arch="$(arch_of "$platform")"
      echo "== building $name for $platform"
      build_image "$name" "$tag" --platform "$platform" --load --tag "release-check/$name:$arch"
    done
  done
}

# <local image> -> the digest of its configuration, which names the image whatever registry
# or tag it is under. `docker image inspect` gives it only with one of Docker's two image
# stores; a saved image names its configuration by that digest with both.
config_of() {
  local digest
  digest="$(docker save "$1" | tar -xOf - manifest.json | jq -r '.[0].Config' | grep -oE '[0-9a-f]{64}')" || return 1
  echo "sha256:$digest"
}

cmd_start() {
  local name platform arch container output state config failed=0
  mkdir -p "$WORK"
  for name in "${NAMES[@]}"; do
    for platform in "${PLATFORM_LIST[@]}"; do
      arch="$(arch_of "$platform")"
      : > "$WORK/started-$name-$arch"
      container="release-check-$name-$arch"
      docker rm --force "$container" > /dev/null 2>&1 || true
      # No --rm: the state is read from the container after the client returns, and should
      # the program keep running, `timeout` ends the client only.
      output="$(timeout 120 docker run --name "$container" --platform "$platform" "release-check/$name:$arch" 2>&1)" || true
      state="$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$container" 2> /dev/null || echo 'missing -')"
      docker rm --force "$container" > /dev/null 2>&1 || true
      echo "== $name for $platform, started with no settings: $state"
      echo "$output"
      if [[ ! "$state" =~ ^exited\ [1-9][0-9]*$ ]] || ! grep -q PLATFORM_ADMIN_KEY <<< "$output"; then
        echo "   NOT as expected: stopped on its own with an exit code other than 0, naming PLATFORM_ADMIN_KEY"
        failed=1
        continue
      fi
      # Which image that was, for `push` to compare with what the registry holds.
      config="$(config_of "release-check/$name:$arch")" || die "cannot read the configuration of release-check/$name:$arch"
      echo "$config" > "$WORK/started-$name-$arch"
      echo "   image configuration $config"
    done
  done
  [ "$failed" -eq 0 ] || die "an image did not refuse to start as expected"
  echo "release: every image refused to start without settings, naming PLATFORM_ADMIN_KEY"
}

cmd_push() {
  local tag="${1:?usage: release.sh push <tag>}" name image ref digest index platform arch manifest config started
  version_of "$tag" > /dev/null || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  for name in "${NAMES[@]}"; do
    for platform in "${PLATFORM_LIST[@]}"; do
      [ -s "$WORK/started-$name-$(arch_of "$platform")" ] || die "$name for $platform has not passed \`release.sh start\`; nothing is pushed"
    done
  done
  for name in "${NAMES[@]}"; do
    image="$IMAGE_PREFIX/$name"
    ref="$image:$tag"
    echo "== pushing $ref for ${PLATFORM_LIST[*]}"
    build_image "$name" "$tag" --platform "$(IFS=,; echo "${PLATFORM_LIST[*]}")" --push \
      --tag "$ref" --metadata-file "$WORK/$name-push.json"
    digest="$(jq -r '."containerimage.digest" // ""' "$WORK/$name-push.json")"
    [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "the build of $ref reported no digest"

    # Ask the registry, not the build: the tag leads to that digest, and behind it stands,
    # for every platform, the very image that `start` ran (same configuration, and with it
    # the same layers).
    # (`{{json .Manifest}}`, because buildx prints its own table for a format that begins
    # with `{{.Manifest`.)
    [ "$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' | jq -r '.digest')" = "$digest" ] \
      || die "$ref does not lead to $digest in the registry"
    index="$(docker buildx imagetools inspect --raw "$image@$digest")"
    for platform in "${PLATFORM_LIST[@]}"; do
      arch="$(arch_of "$platform")"
      if jq -e 'has("manifests")' <<< "$index" > /dev/null; then
        manifest="$(jq -r --arg os "${platform%%/*}" --arg arch "${platform#*/}" \
          '.manifests[] | select(.platform.os == $os and .platform.architecture == $arch) | .digest' <<< "$index")"
      elif [ "${#PLATFORM_LIST[@]}" -eq 1 ]; then
        # Built for one platform only, buildx pushes the image's manifest itself, no index.
        manifest="$digest"
      else
        die "$ref is a single image, not an index of ${PLATFORM_LIST[*]}"
      fi
      [[ "$manifest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$ref has no image for $platform"
      config="$(docker buildx imagetools inspect --raw "$image@$manifest" | jq -r '.config.digest // ""')"
      started="$(cat "$WORK/started-$name-$arch")"
      [ -n "$config" ] && [ "$config" = "$started" ] \
        || die "$ref for $platform is not the image that was started (pushed $config, started $started)"
      echo "   $platform: $manifest, the image that was started"
    done
    echo "release: pushed $ref@$digest"
    echo "$name=$ref@$digest"
    if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$name=$ref@$digest" >> "$GITHUB_OUTPUT"; fi
  done
}

# <tag> <reference>... -> nothing, or dies: one reference per image, in the order of NAMES,
# each one <image>/<name>:<tag>@sha256:<digest>
references_of() {
  local tag="$1" i
  shift
  local refs=("$@")
  [ ${#refs[@]} -eq ${#NAMES[@]} ] || die "expected ${#NAMES[@]} references (${NAMES[*]}), got ${#refs[@]}"
  for i in "${!NAMES[@]}"; do
    [[ "${refs[$i]}" =~ ^[^[:space:]@]+/${NAMES[$i]}:"$tag"@sha256:[0-9a-f]{64}$ ]] \
      || die "not a reference of ${NAMES[$i]} for $tag with a digest: ${refs[$i]}"
  done
}

cmd_notes() {
  local usage='usage: release.sh notes <tag> <auth-gateway> <paygate> <platform-api> <admin-portal>'
  local tag="${1:?$usage}" version platforms
  shift
  version="$(version_of "$tag")" || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  references_of "$tag" "$@"
  changelog_section "$version"
  platforms="${PLATFORM_LIST[*]}"
  cat <<EOF

## Images

Platforms: ${platforms// /, }. The images are published under the tag \`$tag\` and under no other. A tag can be moved, a digest cannot: the release's \`compose.yaml\` names each image with the digest behind the tag, so an installation runs exactly these images. Install from the two files attached to this release, \`compose.yaml\` and \`env.example\` ([Installation](https://ittrail.github.io/saas-stack/install.html)).

\`\`\`yaml
  stack-files:
    image: $1

  auth-gateway:
    image: $1

  paygate:
    image: $2

  platform-api:
    image: $3

  admin-portal:
    image: $4
\`\`\`
EOF
}

cmd_assets() {
  local usage='usage: release.sh assets <tag> <auth-gateway> <paygate> <platform-api> <admin-portal>'
  local tag="${1:?$usage}" version text i left
  shift
  local refs=("$@")
  version="$(version_of "$tag")" || die "the tag $tag is neither v<x.y.z> nor v<x.y.z>-rc.<n>"
  references_of "$tag" "$@"
  compose_names_version "$version"
  mkdir -p "$WORK/assets"
  text="$(cat "$COMPOSE")"
  for i in "${!NAMES[@]}"; do
    text="${text//"$NAMED/${NAMES[$i]}:v$version"/"${refs[$i]}"}"
  done
  # Every name of one of our images, under either prefix, now carries its digest.
  left="$(grep -oE "(${NAMED//./\\.}|${IMAGE_PREFIX//./\\.})/[a-z0-9-]+:[^\"'[:space:]]*" <<< "$text" \
    | grep -vE '@sha256:[0-9a-f]{64}$' || true)"
  [ -z "$left" ] || die "the asset compose.yaml still names an image without a digest: $left"
  {
    echo "# saas-stack $tag: every image is named by its digest. Install and update:"
    echo "# https://ittrail.github.io/saas-stack/install.html"
    printf '%s\n' "$text"
  } > "$WORK/assets/compose.yaml"
  cp deploy/env.example "$WORK/assets/env.example"
  echo "release: $WORK/assets/compose.yaml and $WORK/assets/env.example for $tag"
}

command="${1:-}"
[ $# -eq 0 ] || shift
case "$command" in
  check | build | start | push | notes | assets) "cmd_$command" "$@" ;;
  *) sed -n '2,28p' "$0" >&2; exit 2 ;;
esac
