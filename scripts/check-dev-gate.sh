#!/usr/bin/env bash
# The development stack on a server with TLS (docs/install.md, "On a server with TLS"):
# does its gate serve the demo app beside the stack's own hosts? Caddy adapts the gate's
# Caddyfiles exactly as Compose fills them in for docker_compose_pkg_dev, each mounted
# where the caddy service mounts it. And does anything but the gate listen on the server's
# public addresses? Docker opens a published port past the host's firewall. Nothing is
# started.
# Usage: scripts/check-dev-gate.sh   (needs docker_compose_pkg_dev/.env; the example will do)
set -euo pipefail
export MSYS_NO_PATHCONV=1

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
fail() { echo "check-dev-gate: FAIL $*" >&2; exit 1; }
native() { if command -v cygpath > /dev/null; then cygpath -m "$1"; else echo "$1"; fi; }

cd "$root/docker_compose_pkg_dev"
[ -f .env ] || fail "docker_compose_pkg_dev/.env is missing (cp .env.example .env)"
mkdir "$work/caddy"
# The gate refuses to start without ACME_EMAIL; a placeholder does for reading the files.
ACME_EMAIL="${ACME_EMAIL:-gate-check@example.com}" \
  docker compose -f docker-compose.yml -f compose.build.yaml --profile gate config --format json > "$work/config.json"

open_ports="$(node -e '
  const { services } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  for (const [name, { ports = [] }] of Object.entries(services)) {
    if (name === "caddy") continue;
    for (const p of ports) if (p.host_ip !== "127.0.0.1") console.log(`${name}:${p.published}`);
  }
' < "$work/config.json")"
[ -z "$open_ports" ] || fail "published to the network, and not by the gate: $(tr '\n' ' ' <<< "$open_ports")"
echo "check-dev-gate: ok   nothing but the gate is published to the network"

# Writes each of the caddy service's configs where the service mounts it; prints the
# image, the demo app's host and the portal's host.
mapfile -t facts < <(node -e '
  const fs = require("fs"), path = require("path");
  const c = JSON.parse(fs.readFileSync(0, "utf8"));
  const caddy = c.services.caddy;
  for (const ref of caddy.configs) {
    if (!ref.target.startsWith("/etc/caddy/")) throw new Error("unexpected config target " + ref.target);
    fs.writeFileSync(path.join(process.argv[1], ref.target.slice("/etc/caddy/".length)), c.configs[ref.source].content);
  }
  console.log(caddy.image);
  const app = new URL(c.services["test-app"].environment.APP_URL).host;
  console.log(app);
  console.log("auth." + app.replace(/^test-app\.saas-stack\./, ""));
' "$(native "$work/caddy")" < "$work/config.json")
image="${facts[0]}" app_host="${facts[1]}" portal_host="${facts[2]}"

docker run --rm -v "$(native "$work/caddy"):/etc/caddy:ro" "$image" \
  caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile > "$work/adapted.json" 2> "$work/adapt.log" \
  || { tail -20 "$work/adapt.log" >&2; fail "Caddy refuses the development gate's Caddyfile"; }
hosts="$(node -e '
  const out = [];
  const walk = (v) => { if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
    if (k === "host" && Array.isArray(x)) out.push(...x); else walk(x); } };
  walk(JSON.parse(require("fs").readFileSync(0, "utf8")));
  console.log([...new Set(out)].sort().join("\n"));
' < "$work/adapted.json")"

grep -Fx "$portal_host" > /dev/null <<< "$hosts" || fail "the gate no longer serves the portal ($portal_host); it serves: $(tr '\n' ' ' <<< "$hosts")"
grep -Fx "$app_host" > /dev/null <<< "$hosts" || fail "the gate does not serve the demo app ($app_host); it serves: $(tr '\n' ' ' <<< "$hosts")"
echo "check-dev-gate: ok   the gate serves the demo app ($app_host) beside the stack's hosts"
