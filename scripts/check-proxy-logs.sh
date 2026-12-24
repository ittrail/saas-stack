#!/usr/bin/env bash
# What the two proxies of the stack write about a request: the path, and never the query.
# Sign-in codes, the keys in password-reset links, ID tokens and webhook tokens travel in
# the query, and a log is read by more people than any of them is meant for.
#
#   bash scripts/check-proxy-logs.sh
#
# Starts each proxy once by itself, without a network, with the image and the log settings
# of deploy/compose.yaml, asks it for an address with a query, and reads its log.
set -euo pipefail
export MSYS_NO_PATHCONV=1

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
name="check-proxy-logs-$$"
trap 'docker rm -f "$name" > /dev/null 2>&1 || true; rm -rf "$work"' EXIT
fail() { echo "check-proxy-logs: FAIL $*" >&2; exit 1; }
native() { if command -v cygpath > /dev/null; then cygpath -m "$1"; else echo "$1"; fi; }

cd "$root/deploy"
ACME_EMAIL=logs-check@example.com docker compose --env-file env.example -f compose.yaml --profile gate config --format json > "$work/config.json"

# ask <proxy> <port>: requests /asked with a secret in the query and in the Referer, then
# checks what the container wrote.
ask() {
  local log=""
  for _ in $(seq 1 30); do
    docker exec "$name" wget -q -O /dev/null --header "Referer: https://example.com/from?key=not-for-a-log" \
      "http://127.0.0.1:$2/asked?key=not-for-a-log&token=not-for-a-log" 2> /dev/null || true
    log="$(docker logs "$name" 2>&1)"
    if grep -F /asked > /dev/null <<< "$log"; then break; fi
    sleep 1
  done
  grep -F /asked > /dev/null <<< "$log" || fail "$1 wrote nothing about the request: $(tail -5 <<< "$log")"
  if grep -F not-for-a-log <<< "$log" >&2; then fail "$1 writes the query into its log"; fi
  docker rm -f "$name" > /dev/null
  echo "check-proxy-logs: ok   $1 writes the path and leaves the query out"
}

mapfile -t traefik < <(node -e '
  const { image, command } = JSON.parse(require("fs").readFileSync(0, "utf8")).services.traefik;
  console.log([image, ...command.filter((option) => /^--(entrypoints|log|accesslog)\b/i.test(option))].join("\n"));
' < "$work/config.json")
docker run -d --name "$name" --network none "${traefik[@]}" > /dev/null
ask Traefik 80

# The gate's own log settings, in front of a service that is down: only then does Caddy,
# which keeps no access log here, write about a request.
image="$(node -e '
  const fs = require("fs");
  const c = JSON.parse(fs.readFileSync(0, "utf8"));
  const ref = c.services.caddy.configs.find((x) => x.target === "/etc/caddy/Caddyfile");
  fs.writeFileSync(process.argv[1], c.configs[ref.source].content);
  console.log(c.services.caddy.image);
' "$(native "$work/Caddyfile")" < "$work/config.json")"
docker run --rm --network none -v "$(native "$work"):/work:ro" "$image" \
  caddy adapt --config /work/Caddyfile --adapter caddyfile > "$work/adapted.json" 2> "$work/adapt.log" \
  || { tail -20 "$work/adapt.log" >&2; fail "Caddy refuses the gate's Caddyfile"; }
node -e '
  const { logging } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const routes = [{ handle: [{ handler: "reverse_proxy", upstreams: [{ dial: "127.0.0.1:1" }] }] }];
  console.log(JSON.stringify({ logging, apps: { http: { servers: { gate: { listen: [":8080"], routes } } } } }));
' < "$work/adapted.json" > "$work/gate.json"
docker run -d --name "$name" --network none -v "$(native "$work"):/work:ro" "$image" caddy run --config /work/gate.json > /dev/null
ask Caddy 8080
