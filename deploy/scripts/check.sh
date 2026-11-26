#!/bin/bash
# Checks the production setup offline: no AWS account, domain or server needed.
#
#   deploy/scripts/check.sh
#
# 1. shellcheck on every script (in Docker, pinned).
# 2. The server settings: SERVER_ENV_KEYS matches what the server actually uses.
# 3. compose.prod.yaml with the example env file.
# 4. The Caddyfile: `caddy validate`, then a real Caddy with dummy secrets in front of
#    a dummy API, and the requests that must pass or be refused.
# 5. The CDK stacks: unit tests (including the names the scripts rely on) and
#    `cdk synth` with placeholder values.
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

SHELLCHECK_IMAGE=koalaman/shellcheck:v0.11.0
# Keep equal to the caddy image in compose.prod.yaml.
CADDY_IMAGE=$(sed -n 's/^ *image: \(caddy:.*\)$/\1/p' "$DEPLOY_DIR/compose.prod.yaml")
[[ -n $CADDY_IMAGE ]] || die "no caddy image in compose.prod.yaml"

work=$(mktemp -d)
net="styler-check-$$"
cleanup() {
  docker rm -f "$net-api" "$net-edge" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

step "shellcheck"
cd "$REPO_ROOT"
scripts=(deploy/scripts/lib/common.sh deploy/scripts/*.sh deploy/scripts/server/* infrastructure/cdk.sh infrastructure/lib/server-init.sh)
docker run --rm -v "$REPO_ROOT:/mnt:ro" -w /mnt "$SHELLCHECK_IMAGE" --shell=bash --external-sources \
  --source-path=SCRIPTDIR "${scripts[@]}"
echo "ok: ${#scripts[@]} scripts"

step "Server settings: one list"
# Every ${VAR} in compose.prod.yaml (except the release tag) and every setting the server
# scripts read must be in SERVER_ENV_KEYS, which deploy-backend.sh writes to the server.
used=$(
  {
    grep -oE '\$\{[A-Z0-9_]+' "$DEPLOY_DIR/compose.prod.yaml" | cut -c3-
    grep -ohE '\b(BACKUP_BUCKET|S3_[A-Z_]+|POSTGRES_[A-Z_]+)\b' "$SCRIPTS_DIR"/server/*
  } | grep -vx API_IMAGE_TAG | sort -u
)
unknown=$(comm -23 <(echo "$used") <(printf '%s\n' "${SERVER_ENV_KEYS[@]}" | sort -u))
[[ -z $unknown ]] || die "used on the server but missing from SERVER_ENV_KEYS (lib/common.sh): $unknown"
unused=$(comm -13 <(echo "$used") <(printf '%s\n' "${SERVER_ENV_KEYS[@]}" | sort -u))
[[ -z $unused ]] || die "in SERVER_ENV_KEYS (lib/common.sh) but never used on the server: $unused"
echo "ok: ${#SERVER_ENV_KEYS[@]} settings"

step "compose.prod.yaml with .env.prod.example"
# The derived settings are not in the example; deploy-backend.sh adds them on the server.
derived=()
for key in "${SERVER_ENV_KEYS[@]}"; do
  grep -q "^$key=" "$DEPLOY_DIR/.env.prod.example" || derived+=("$key=")
done
env "${derived[@]}" API_IMAGE_TAG=check \
  docker compose -f "$DEPLOY_DIR/compose.prod.yaml" --env-file "$DEPLOY_DIR/.env.prod.example" config --quiet
echo "ok (derived: ${derived[*]%=})"

step "Caddyfile: validate"
storefront_secret=$(openssl rand -hex 32)
admin_secret=$(openssl rand -hex 32)
docker run --rm -v "$DEPLOY_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -e ORIGIN_DOMAIN=origin.example.com -e STOREFRONT_ORIGIN_SECRET="$storefront_secret" \
  -e ADMIN_ORIGIN_SECRET="$admin_secret" "$CADDY_IMAGE" \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | tail -1

step "Caddyfile: who gets through"
# A dummy API on the name the Caddyfile proxies to (api:8000) that echoes what it got.
printf ':8000 {\n\trespond "api secret=[{header.X-Origin-Secret}] ip=[{header.CloudFront-Viewer-Address}]"\n}\n' \
  >"$work/Upstream"
docker network create "$net" >/dev/null
docker run -d --name "$net-api" --network "$net" --network-alias api \
  -v "$work/Upstream:/etc/caddy/Caddyfile:ro" "$CADDY_IMAGE" >/dev/null

# start_edge STOREFRONT_SECRET ADMIN_SECRET: the real Caddyfile, over plain HTTP.
start_edge() {
  docker rm -f "$net-edge" >/dev/null 2>&1 || true
  docker run -d --name "$net-edge" --network "$net" -e ORIGIN_DOMAIN=http://:8080 \
    -e STOREFRONT_ORIGIN_SECRET="$1" -e ADMIN_ORIGIN_SECRET="$2" \
    -v "$DEPLOY_DIR/Caddyfile:/etc/caddy/Caddyfile:ro" "$CADDY_IMAGE" >/dev/null
  local _
  for _ in $(seq 20); do
    docker logs "$net-edge" 2>&1 | grep -q '"serving initial configuration"' && return
    sleep 0.5
  done
  docker logs "$net-edge" >&2
  die "caddy did not start"
}

failures=0
# expect STATUS DESCRIPTION SECRET PATH [BODY_PART]
expect() {
  local want=$1 what=$2 secret=$3 path=$4 body_part=${5:-} out status
  local args=(wget -q -S -O- --header "CloudFront-Viewer-Address: 198.51.100.7:4711")
  [[ $secret == none ]] || args+=(--header "X-Origin-Secret: $secret")
  # Sent from the dummy API's container, which is already on the same network.
  out=$(docker exec "$net-api" "${args[@]}" "http://$net-edge:8080$path" 2>&1 || true)
  status=$(grep -o 'HTTP/1.1 [0-9]*' <<<"$out" | head -1 | cut -d' ' -f2)
  if [[ $status == "$want" && $out == *"$body_part"* ]]; then
    printf '  ok    %s %s\n' "$status" "$what"
  else
    printf '  FAIL  %s (wanted %s, got %s)\n%s\n' "$what" "$want" "${status:-nothing}" "$out"
    failures=$((failures + 1))
  fi
}

start_edge "$storefront_secret" "$admin_secret"
expect 403 "no secret on /api/products" none /api/products
expect 403 "wrong secret on /api/products" "$(openssl rand -hex 32)" /api/products
expect 200 "storefront secret on /api/products, secret not passed on" "$storefront_secret" /api/products \
  "api secret=[] ip=[198.51.100.7:4711]"
expect 403 "storefront secret on /api/admin/orders" "$storefront_secret" /api/admin/orders
expect 403 "storefront secret on /API/ADMIN/orders" "$storefront_secret" /API/ADMIN/orders
expect 403 "storefront secret on /api/%61dmin/orders" "$storefront_secret" /api/%61dmin/orders
expect 403 "storefront secret on /api/admin" "$storefront_secret" /api/admin
expect 200 "admin secret on /api/admin/orders" "$admin_secret" /api/admin/orders "api secret=[]"
expect 403 "admin secret on /api/products" "$admin_secret" /api/products
expect 403 "storefront secret on /health" "$storefront_secret" /health
expect 403 "admin secret on /docs" "$admin_secret" /docs

start_edge "" ""
expect 403 "empty secrets configured, empty header" "" /api/products
expect 403 "empty secrets configured, empty header on admin" "" /api/admin/orders
expect 403 "empty secrets configured, no header" none /api/products
((failures == 0)) || die "$failures Caddy check(s) failed"

step "CDK: tests and synth with placeholder values"
cd "$REPO_ROOT/infrastructure"
corepack pnpm install --frozen-lockfile >/dev/null
corepack pnpm typecheck
corepack pnpm test
corepack pnpm synth:check

step "All checks passed"
