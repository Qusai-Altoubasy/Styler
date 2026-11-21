#!/bin/bash
# Runs on the server, called by deploy-backend.sh once the image is loaded:
#   /opt/styler/release.sh <commit hash>
#
# The database is backed up, then migrated as its own step: if the migration fails,
# the script stops and the running version is untouched. Then the new API starts; if
# it is not healthy within 90 seconds, the previous image is started again. The
# database stays on the new migration, which is why migrations are backward compatible.
set -euo pipefail
cd /opt/styler

NEW=${1:?usage: release.sh <commit hash>}
DC=/opt/styler/dc

# release.env: the running version and the one before it (the rollback target).
release_value() { sed -n "s/^$1=//p" release.env 2>/dev/null || true; }
CURRENT=$(release_value API_IMAGE_TAG)
BEFORE=$(release_value PREVIOUS_API_IMAGE_TAG)
# Releasing the running commit again (e.g. after a settings change) keeps the older
# version as the rollback target, instead of "rolling back" to the same image.
if [[ $NEW == "$CURRENT" ]]; then
  PREV=$BEFORE
else
  PREV=$CURRENT
fi

step() { printf '\n==> %s\n' "$*"; }
# set_release RUNNING PREVIOUS
set_release() {
  printf 'API_IMAGE_TAG=%s\nPREVIOUS_API_IMAGE_TAG=%s\n' "$1" "$2" >release.env.new
  mv release.env.new release.env
}

docker image inspect "styler-api:$NEW" >/dev/null || { echo "image styler-api:$NEW is not loaded" >&2; exit 1; }

step "Database"
API_IMAGE_TAG=$NEW $DC up -d --wait db

step "Backup before migrating"
./backup.sh pre-deploy

step "Migrating (alembic upgrade head)"
if ! API_IMAGE_TAG=$NEW $DC run --rm --no-deps api alembic upgrade head; then
  echo "Migration failed: nothing was switched; ${CURRENT:-no version} keeps running." >&2
  exit 1
fi

step "Starting $NEW"
set_release "$NEW" "$PREV"
if ! $DC up -d --wait --wait-timeout 90 api caddy; then
  $DC logs --tail 50 api >&2 || true
  if [[ -n $PREV ]]; then
    step "Not healthy: rolling back to $PREV"
    # PREV's own predecessor is only known when PREV was the running version.
    if [[ $PREV == "$CURRENT" ]]; then set_release "$PREV" "$BEFORE"; else set_release "$PREV" ""; fi
    $DC up -d --wait --wait-timeout 90 api
    echo "Rolled back to $PREV. The database stays on the new migration." >&2
  else
    echo "Not healthy, and there is no previous version to roll back to." >&2
  fi
  exit 1
fi
# A changed Caddyfile is picked up without dropping connections.
$DC exec -T caddy caddy reload --config /etc/caddy/Caddyfile

step "Nightly backup (cron, 00:30 UTC = 03:30 in Jordan)"
cron_line="30 0 * * * /opt/styler/backup.sh nightly >>/opt/styler/backups/backup.log 2>&1"
{ crontab -l 2>/dev/null | grep -vF '/opt/styler/backup.sh nightly' || true; echo "$cron_line"; } | crontab -
crontab -l | grep -F 'backup.sh nightly'

step "Keeping the last two images"
docker image ls styler-api --format '{{.Tag}}' | while read -r tag; do
  [[ $tag == "$NEW" || $tag == "$PREV" ]] && continue
  if docker image rm "styler-api:$tag" >/dev/null; then echo "removed styler-api:$tag"; fi
done

echo
echo "Released $NEW (previous: ${PREV:-none})."
