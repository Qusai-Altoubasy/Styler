#!/bin/bash
# Runs on the server, called by deploy-backend.sh once the image is loaded and the new
# release folder is in place:
#   /opt/styler/releases/<release>/release.sh [--force]
#
# A release whose files are all the same as the running one's (same commit, same
# settings) changes nothing: its folder is deleted and nothing restarts, so `previous`
# keeps pointing at a real earlier release. --force releases it anyway.
#
# A release is a folder under /opt/styler/releases/, named <UTC time>-<commit hash>,
# with everything the server runs: .env.prod, release.env (API_IMAGE_TAG), the compose
# file, the Caddyfile and these scripts. Nothing in it changes after the upload.
#   /opt/styler/current    the running release
#   /opt/styler/previous   the release before it
# Both links move only once the new release is healthy, so a failure needs nothing
# undone: the running release is started again from its own folder, files included.
#
# The database is backed up, then migrated as its own step: if the migration fails,
# the script stops and the running release is untouched. Then the new API and Caddy
# start; if they are not healthy within 90 seconds, the running release is started
# again. The database stays on the new migration, which is why migrations are backward
# compatible. A failed release folder is deleted, so it never becomes `previous`.
set -euo pipefail
readonly BASE=/opt/styler
NEW=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
FORCE=${1:-}
[[ -z $FORCE || $FORCE == --force ]] || { echo "usage: release.sh [--force]" >&2; exit 1; }
cd "$BASE"
CURRENT=""
[[ -L current ]] && CURRENT=$(readlink -f current)

step() { printf '\n==> %s\n' "$*"; }
# give_up MESSAGE: deletes the new release folder and stops.
give_up() {
  echo "$1" >&2
  rm -rf "$NEW"
  exit 1
}
# link TARGET NAME: points NAME at TARGET in one step (a rename), never half-written.
link() {
  ln -sfn "$1" "$BASE/.link.new"
  mv -T "$BASE/.link.new" "$2"
}
image_tag() { sed -n 's/^API_IMAGE_TAG=//p' "$1/release.env"; }

[[ $NEW == "$BASE"/releases/* ]] || { echo "release.sh must run from $BASE/releases/<release>/" >&2; exit 1; }
[[ $NEW != "$CURRENT" ]] || { echo "$(basename "$NEW") is already the running release" >&2; exit 1; }
if [[ -n $CURRENT && -z $FORCE ]] && diff -rq "$CURRENT" "$NEW" >/dev/null; then
  rm -rf "$NEW"
  echo "Nothing changed: $(basename "$CURRENT") already runs this commit with these settings."
  echo "Nothing was restarted. To restart it anyway: deploy/scripts/deploy-backend.sh --force"
  exit 0
fi
TAG=$(image_tag "$NEW")
docker image inspect "styler-api:$TAG" >/dev/null || give_up "image styler-api:$TAG is not loaded"
echo "release $(basename "$NEW") (running: $(basename "${CURRENT:-none}"))"

step "Database"
"$NEW/dc" up -d --wait db

step "Backup before migrating"
"$NEW/backup.sh" pre-deploy

step "Migrating (alembic upgrade head)"
"$NEW/dc" run --rm --no-deps api alembic upgrade head ||
  give_up "Migration failed: nothing was switched; $(basename "${CURRENT:-none}") keeps running."

step "Starting the API and Caddy"
# --no-deps: the database was started above and is not touched again, here or below.
if ! "$NEW/dc" up -d --no-deps --wait --wait-timeout 90 api caddy; then
  "$NEW/dc" logs --tail 50 api >&2 || true
  if [[ -n $CURRENT ]]; then
    step "Not healthy: starting $(basename "$CURRENT") again"
    "$CURRENT/dc" up -d --no-deps --wait --wait-timeout 90 api caddy ||
      echo "The running release did not come back healthy either: check $BASE/dc ps" >&2
    give_up "Rolled back to $(basename "$CURRENT"), with its own files. The database stays on the new migration."
  fi
  give_up "Not healthy, and there is no previous release to go back to."
fi

link "$NEW" current
[[ -z $CURRENT ]] || link "$CURRENT" previous
# Fixed paths for people, cron and deploy/scripts/restore.sh, always pointing into the running release.
for name in dc backup.sh restore-db.sh; do
  link "current/$name" "$name"
done

step "Nightly backup (cron, 00:30 UTC = 03:30 in Jordan)"
cron_line="30 0 * * * $BASE/backup.sh nightly >>$BASE/backups/backup.log 2>&1"
{ crontab -l 2>/dev/null | grep -vF 'backup.sh nightly' || true; echo "$cron_line"; } | crontab -
crontab -l | grep -F 'backup.sh nightly'

step "Keeping the last two releases and their images"
keep_tags=()
for dir in "$BASE"/releases/*; do
  if [[ $dir == "$NEW" || $dir == "$CURRENT" ]]; then
    keep_tags+=("$(image_tag "$dir")")
  else
    rm -rf "$dir"
    echo "removed release $(basename "$dir")"
  fi
done
docker image ls styler-api --format '{{.Tag}}' | while read -r tag; do
  [[ " ${keep_tags[*]} " == *" $tag "* ]] && continue
  if docker image rm "styler-api:$tag" >/dev/null; then echo "removed styler-api:$tag"; fi
done

echo
echo "Released $(basename "$NEW") (previous: $(basename "${CURRENT:-none}"))."
