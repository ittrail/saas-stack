#!/usr/bin/env bash
# Does deploy/compose.yaml, with only an .env beside it, bring up a database with the
# stack's schema and a Keycloak with the stack's theme?
#
#   bash scripts/deploy-smoke.sh [gateway image]     (default saas-stack-dev/auth-gateway:local)
#
# It copies compose.yaml into a temporary folder, writes an .env from env.example with
# every CHANGE_ME value replaced by a random one, and a compose.override.yaml that points
# stack-files and auth-gateway at the given image, the way an operator would test a build.
# Then, in the Compose project saas-stack-smoke, it starts stack-files, postgres, db-migrate
# and keycloak, with the auth-gateway Keycloak depends on, and asserts:
#
#   a) the volume keys postgres-data, valkey-data and license_roots, and the networks
#      default, data and socket-proxy, are what they have always been: a renamed key
#      would leave an existing installation's data behind;
#   b) db-migrate exits 0, the four service roles exist and migration 006's
#      paygate_db.licenses.cluster_id is there;
#   c) Keycloak turns healthy within 180 s and holds the stack theme;
#   d) a file written into the theme volume is gone after the next `up`, which
#      runs stack-files again;
#   e) the gate's Caddyfile, as Compose fills it in from .env, is one Caddy accepts, and
#      its CSP lets the portal's plan page open Paddle's checkout; every site in it
#      refuses a request with a Content-Encoding;
#   f) Postgres's healthcheck fails while the image's init server runs: that server takes
#      no network connections, and db-migrate, which connects over the network and does
#      not restart, would meet it on a first install;
#   g) PayGate and the portal's Paddle.js run in one Paddle environment: ENVIRONMENT, or
#      PADDLE_ENVIRONMENT when it is set. A production PayGate behind a sandbox checkout
#      fails every Paddle payment;
#   h) the auth-gateway says whether a sign-in may go on to Keycloak, on the port the
#      Traefik middleware names, without waiting for Keycloak, and refuses a request whose
#      client only Keycloak's reading of the query would find.
#
# It removes the project and its volumes at the end, whatever happened.
# Exit 0: all eight hold. Exit 1: one does not.
set -euo pipefail
# Git Bash on Windows would turn container paths into Windows paths before docker sees them.
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."

image="${1:-saas-stack-dev/auth-gateway:local}"
project=saas-stack-smoke
services=(stack-files postgres db-migrate keycloak)

fail() { echo "deploy-smoke: FAIL $*" >&2; exit 1; }
ok() { echo "deploy-smoke: ok   $*"; }

[ -f deploy/compose.yaml ] || fail "there is no deploy/compose.yaml"
[ -f deploy/env.example ] || fail "there is no deploy/env.example"

work="$(mktemp -d)"
# The same folder as docker.exe on Windows must name it (path conversion is off, above).
dir="$work"
if command -v cygpath > /dev/null; then dir="$(cygpath -m "$work")"; fi
compose() { docker compose -p "$project" --project-directory "$dir" -f "$dir/compose.yaml" -f "$dir/compose.override.yaml" "$@"; }
cleanup() {
  compose --profile gate down -v --remove-orphans > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

cp deploy/compose.yaml "$work/compose.yaml"
while IFS= read -r line || [ -n "$line" ]; do
  line="${line%$'\r'}"
  if [[ "$line" =~ ^([A-Z0-9_]+)=.*CHANGE_ME ]]; then
    echo "${BASH_REMATCH[1]}=$(openssl rand -hex 24)"
  elif [[ "$line" =~ ^COMPOSE_PROFILES= ]]; then
    echo "COMPOSE_PROFILES="   # no Caddy: it would ask Let's Encrypt for certificates
  elif [[ "$line" =~ ^ACME_EMAIL= ]]; then
    echo "ACME_EMAIL=smoke@example.test"
  else
    echo "$line"
  fi
done < deploy/env.example > "$work/.env"
# Fixed subnets: a host with many Compose projects can have no address pool left for
# Docker to pick from. SMOKE_SUBNET picks another /16 if 10.213 is taken.
net="${SMOKE_SUBNET:-10.213}"
cat > "$work/compose.override.yaml" <<EOF
services:
  stack-files:
    image: $image
  auth-gateway:
    image: $image
networks:
  default:
    ipam:
      config: [{subnet: $net.1.0/24}]
  data:
    ipam:
      config: [{subnet: $net.2.0/24}]
  socket-proxy:
    ipam:
      config: [{subnet: $net.3.0/24}]
EOF

container() { compose ps -a -q "$1"; }
state() { docker inspect -f "{{.State.$2}}" "$(container "$1")"; }

# Waits up to $2 seconds for the one-shot $1 to stop, then prints its exit code.
exit_code_of() {
  local waited=0
  until [ -n "$(container "$1")" ] && [ "$(state "$1" Status)" = exited ]; do
    [ "$waited" -lt "$2" ] || fail "$1 did not finish within $2 s"
    sleep 2; waited=$((waited + 2))
  done
  state "$1" ExitCode
}

# a) the names an existing installation's data and wiring hang on
volumes="$(compose config --volumes)"
for v in postgres-data valkey-data license_roots; do
  grep -qx "$v" <<< "$volumes" || fail "a) the volume key $v is gone (keys: $(tr '\n' ' ' <<< "$volumes"))"
done
networks="$(compose config --networks)"
for n in default data socket-proxy; do
  grep -qx "$n" <<< "$networks" || fail "a) the network $n is gone (networks: $(tr '\n' ' ' <<< "$networks"))"
done
ok "a) volumes postgres-data, valkey-data, license_roots and networks default, data, socket-proxy"

compose up -d "${services[@]}" > "$work/up.log" 2>&1 || { tail -20 "$work/up.log" >&2; compose logs stack-files >&2; fail "compose up failed"; }

# b) the schema
code="$(exit_code_of db-migrate 180)"
[ "$code" = 0 ] || { compose logs db-migrate | tail -20 >&2; fail "b) db-migrate exited $code"; }
pg_user="$(grep -E '^POSTGRES_USER=' "$work/.env" | cut -d= -f2-)"
psql() { compose exec -T postgres psql -U "$pg_user" -At "$@"; }
roles="$(psql -d postgres -c 'select rolname from pg_roles')"
for r in keycloak_role auth_gateway_role paygate_role platform_api_role; do
  grep -qx "$r" <<< "$roles" || fail "b) the role $r is missing"
done
column="$(psql -d paygate_db -c "select 1 from information_schema.columns where table_name = 'licenses' and column_name = 'cluster_id'")"
[ "$column" = 1 ] || fail "b) paygate_db.licenses.cluster_id is missing: migration 006 did not run"
ok "b) db-migrate exit 0, the four service roles, paygate_db.licenses.cluster_id"

# h) The question Traefik asks before every sign-in to Keycloak, asked from inside the
#    gateway's container at the address the middleware's label holds.
edge="$(compose config --format json | node -e '
  const labels = JSON.parse(require("fs").readFileSync(0, "utf8")).services.keycloak.labels;
  console.log(labels["traefik.http.middlewares.keycloak-authorize.forwardauth.address"] ?? "");')"
[ -n "$edge" ] || fail "h) the keycloak-authorize middleware names no address"
ask='
  const statuses = [];
  for (const query of ["client_id=account-console&response_type=code", "=client_id=https%3A%2F%2Fexample.com%2Fc.json"]) {
    const headers = { "x-forwarded-method": "GET", "x-forwarded-uri": `/realms/saas-stack/protocol/openid-connect/auth?${query}` };
    statuses.push((await fetch(process.argv[1], { headers })).status);
  }
  console.log(statuses.join(" "));'
waited=0
until answer="$(compose exec -T auth-gateway node --input-type=module -e "$ask" "$edge" 2> /dev/null)"; do
  [ "$waited" -lt 60 ] || { compose logs auth-gateway | tail -20 >&2; fail "h) the auth-gateway does not answer at $edge"; }
  sleep 1; waited=$((waited + 1))
done
[ "$answer" = "204 400" ] || fail "h) the auth-gateway answered $answer, not 204 400"
ok "h) the auth-gateway answers for sign-ins (Keycloak: $(state keycloak Health.Status))"

# c) Keycloak with the stack theme
waited=0
until [ "$(state keycloak Health.Status)" = healthy ]; do
  [ "$waited" -lt 180 ] || { compose logs keycloak | tail -30 >&2; fail "c) Keycloak is not healthy after 180 s"; }
  sleep 5; waited=$((waited + 5))
done
compose cp keycloak:/opt/keycloak/themes/saas-stack/login/theme.properties - > /dev/null \
  || fail "c) Keycloak has no theme saas-stack"
ok "c) Keycloak healthy after ${waited} s, theme saas-stack in place"

# d) an update drops what a release no longer ships
docker run --rm --network none -v "${project}_keycloak-theme:/v" --entrypoint sh "$image" -c 'echo stale > /v/stale.txt' \
  || fail "d) could not write into the theme volume"
compose up -d "${services[@]}" > "$work/up2.log" 2>&1 || { tail -20 "$work/up2.log" >&2; fail "the second compose up failed"; }
sleep 2
code="$(exit_code_of stack-files 60)"
[ "$code" = 0 ] || fail "d) stack-files exited $code on the second up"
if docker run --rm --network none -v "${project}_keycloak-theme:/v:ro" --entrypoint sh "$image" -c 'test -e /v/stale.txt'; then
  fail "d) stale.txt survived the second up"
fi
ok "d) the second up ran stack-files again (exit 0) and stale.txt is gone"

# e) the gate's Caddyfile; `run` publishes no port and starts no dependency
compose --profile gate run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile   > "$work/caddy.log" 2>&1 || { tail -20 "$work/caddy.log" >&2; fail "e) Caddy refuses the gate's Caddyfile"; }
# The portal's plan page opens Paddle's checkout: paddle.js and its stylesheet from
# Paddle's CDN, the overlay in a frame from buy.paddle.com, and in production the script
# of Paddle Retain. The portal sends no CSP of its own, so the edge's is the one that counts.
compose --profile gate run --rm --no-deps caddy caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile \
  > "$work/caddy.json" 2> "$work/caddy-adapt.log" || { tail -20 "$work/caddy-adapt.log" >&2; fail "e) Caddy cannot adapt the gate's Caddyfile"; }
missing="$(node -e '
  const find = (v) => {
    if (!v || typeof v !== "object") return "";
    if (Array.isArray(v["Content-Security-Policy"])) return v["Content-Security-Policy"][0];
    for (const x of Object.values(v)) { const r = find(x); if (r) return r; }
    return "";
  };
  const csp = find(JSON.parse(require("fs").readFileSync(0, "utf8")));
  const directives = Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map((d) => [d[0], d.slice(1)]));
  const need = {
    "script-src": ["https://cdn.paddle.com", "https://sandbox-cdn.paddle.com", "https://public.profitwell.com"],
    "style-src": ["https://cdn.paddle.com", "https://sandbox-cdn.paddle.com"],
    "frame-src": ["https://buy.paddle.com", "https://sandbox-buy.paddle.com"],
  };
  const missing = Object.entries(need).flatMap(([d, hosts]) => hosts.filter((h) => !(directives[d] || []).includes(h)).map((h) => d + " " + h));
  console.log(csp ? missing.join(", ") : "no Content-Security-Policy header at all");
' < "$work/caddy.json")"
[ -z "$missing" ] || fail "e) the gate's CSP blocks Paddle's checkout: $missing"
open="$(node -e '
  // Per site: is there a route that answers 415 to any Content-Encoding, before the proxy?
  const flat = (routes) => (routes || []).flatMap((r) => (r.handle || []).flatMap((h) =>
    h.handler === "subroute" ? flat(h.routes) : [{ match: r.match || [], ...h }]));
  const servers = Object.values(JSON.parse(require("fs").readFileSync(0, "utf8")).apps.http.servers);
  const sites = servers.flatMap((s) => s.routes);
  const open = sites.filter((site) => {
    const steps = flat([{ handle: site.handle }]);
    const refuse = steps.findIndex((h) => h.handler === "static_response" && String(h.status_code) === "415"
      && h.match.some((m) => JSON.stringify(m) === JSON.stringify({ header: { "Content-Encoding": ["*"] } })));
    return refuse === -1 || refuse > steps.findIndex((h) => h.handler === "reverse_proxy");
  });
  console.log(sites.length === 0 ? "no site at all" : open.flatMap((s) => (s.match || []).flatMap((m) => m.host || [])).join(", "));
' < "$work/caddy.json")"
[ -z "$open" ] || fail "e) the gate passes compressed request bodies on: $open"
ok "e) Caddy accepts the gate's Caddyfile, its CSP lets the portal open Paddle's checkout, and it refuses compressed request bodies"

# f) The healthcheck as Compose fills it in, run inside a Postgres whose init takes 20 s
#    longer: while the init scripts run, it must fail; once Postgres is up, it must pass.
#    SMOKE_INIT_SECONDS makes that longer, for a machine on which one docker command can
#    take many seconds: the question must reach Postgres before its init is over.
health="$(compose config --format json | node -e '
  const t = JSON.parse(require("fs").readFileSync(0, "utf8")).services.postgres.healthcheck.test;
  if (t[0] !== "CMD-SHELL") { console.error("unexpected healthcheck form " + t[0]); process.exit(1); }
  console.log(t[1]);')" || fail "f) cannot read the postgres healthcheck"
pg_image="$(compose config --format json | node -e '
  console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).services.postgres.image)')"
init_seconds="${SMOKE_INIT_SECONDS:-20}"
printf '#!/bin/sh\nsleep %s\n' "$init_seconds" > "$work/slow-init.sh"
chmod 755 "$work/slow-init.sh"
slow="saas-stack-smoke-slow-postgres-$$"
docker run -d --name "$slow" --network none -e "POSTGRES_USER=$pg_user" -e POSTGRES_PASSWORD=smoke \
  -v "$dir/slow-init.sh:/docker-entrypoint-initdb.d/slow-init.sh:ro" "$pg_image" > /dev/null
trap 'docker rm -f "$slow" > /dev/null 2>&1 || true; cleanup' EXIT
waited=0
# The entrypoint runs an executable script and sources any other ("running" or
# "sourcing"); a bind mount from Windows is always executable, one on Linux keeps its mode.
# grep reads to the end rather than -q: under pipefail, `docker logs | grep -q` fails as
# soon as docker logs writes its next line into the closed pipe.
until docker logs "$slow" 2>&1 | grep -E '(running|sourcing) /docker-entrypoint-initdb.d/slow-init.sh' > /dev/null; do
  [ "$waited" -lt 60 ] || fail "f) the slow init script never started"
  sleep 1; waited=$((waited + 1))
done
sleep 2
if docker exec "$slow" sh -c "$health" > /dev/null 2>&1; then
  fail "f) the healthcheck ($health) passes while Postgres's init server runs"
fi
waited=0
until docker exec "$slow" sh -c "$health" > /dev/null 2>&1; do
  [ "$waited" -lt $((init_seconds + 70)) ] || fail "f) the healthcheck ($health) never passes after the init"
  sleep 2; waited=$((waited + 2))
done
docker logs "$slow" 2>&1 | grep 'PostgreSQL init process complete' > /dev/null \
  || fail "f) the healthcheck passed before Postgres finished its init"
ok "f) the healthcheck ($health) fails during the init and passes once Postgres is up"

# g) The Paddle environment of PayGate and of the portal, as Compose fills them in. The
#    shell's values outrank .env; an empty PADDLE_ENVIRONMENT counts as unset.
for pair in production: sandbox: production:sandbox sandbox:production; do
  environment="${pair%%:*}" paddle="${pair#*:}"
  want="${paddle:-$environment}"
  got="$(ENVIRONMENT="$environment" PADDLE_ENVIRONMENT="$paddle" compose config --format json | node -e '
    const s = JSON.parse(require("fs").readFileSync(0, "utf8")).services;
    console.log(`${s.paygate.environment.PADDLE_ENVIRONMENT} ${s["admin-portal"].environment.PADDLE_ENVIRONMENT}`);')"
  [ "$got" = "$want $want" ] \
    || fail "g) ENVIRONMENT=$environment PADDLE_ENVIRONMENT=$paddle: PayGate and the portal get \"$got\", not $want for both"
done
ok "g) PayGate and the portal's Paddle.js run in one Paddle environment"

echo "deploy-smoke: deploy/compose.yaml passes with $image"
