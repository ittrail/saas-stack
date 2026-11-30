# Seeds two throwaway users on a development installation, runs lb-e2e.js inside paygate, and cleans up whatever happens.
# Usage: STACK_DIR=<checkout> [INSTALL_DIR=<installation folder>] bash scripts/license-binding-dev-e2e/run-on-dev.sh
#   STACK_DIR    the checkout, as an absolute path; lb-e2e.js is copied from it.
#   INSTALL_DIR  the folder whose compose file and .env run the stack: a release's compose.yaml
#                beside its .env, or the development stack. Default: $STACK_DIR/docker_compose_pkg_dev.
# Exits with lb-e2e.js's status, 0 when every check passed. A missing folder, .env or Postgres stops it
# before any change; it does change whatever installation INSTALL_DIR names, so never name a production one.
: "${STACK_DIR:?Set STACK_DIR to your checkout}"
cd "${INSTALL_DIR:-$STACK_DIR/docker_compose_pkg_dev}" || exit 1
[ -f .env ] || { echo "no .env in $PWD" >&2; exit 1; }
[ -f "$STACK_DIR/scripts/license-binding-dev-e2e/lb-e2e.js" ] || { echo "no scripts/license-binding-dev-e2e/lb-e2e.js under STACK_DIR=$STACK_DIR" >&2; exit 1; }
U=$(grep -E "^POSTGRES_USER=" .env | cut -d= -f2-)
PADM=$(grep -E "^PLATFORM_ADMIN_KEY=" .env | cut -d= -f2-)
q() { docker compose exec -T postgres psql -U "$U" -d "$1" -Atc "$2" </dev/null; }
U1=$(q paygate_db "select gen_random_uuid()")
U2=$(q paygate_db "select gen_random_uuid()")
[ -n "$U1" ] && [ -n "$U2" ] || { echo "postgres in $PWD did not answer" >&2; exit 1; }
BEFORE=$(q platform_db "select coalesce(config->'licensing','null') from apps where app_id='test-app'")
echo "test-app licensing before: $BEFORE"
cleanup() {
  q paygate_db "delete from licenses where user_id in ('$U1','$U2')"
  q paygate_db "delete from subscriptions where user_id in ('$U1','$U2')"
  if [ "$BEFORE" = "null" ]; then
    q platform_db "update apps set config = config - 'licensing' where app_id='test-app'"
  fi
  echo "cleanup done; test-app licensing now: $(q platform_db "select coalesce(config->'licensing','null') from apps where app_id='test-app'")"
  echo "leftover rows: licences $(q paygate_db "select count(*) from licenses where user_id in ('$U1','$U2')"), subscriptions $(q paygate_db "select count(*) from subscriptions where user_id in ('$U1','$U2')")"
}
trap cleanup EXIT
q platform_db "update apps set config = jsonb_set(coalesce(config,'{}'::jsonb), '{licensing}', '{\"plans\":{\"pro\":{}}}'::jsonb) where app_id='test-app'"
for u in $U1 $U2; do
  q paygate_db "insert into subscriptions (app_id,user_id,tier,status,billing_cycle,current_period_start,current_period_end) values ('test-app','$u','pro','active','monthly',now(),now()+interval '30 days')"
done
docker compose cp "$STACK_DIR/scripts/license-binding-dev-e2e/lb-e2e.js" paygate:/tmp/lb-e2e.js >/dev/null
docker compose exec -T -e PADM="$PADM" -e U1="$U1" -e U2="$U2" paygate node /tmp/lb-e2e.js </dev/null
rc=$?
echo "exit $rc"
exit "$rc"
