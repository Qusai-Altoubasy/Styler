#!/bin/bash
# Replaces the production database with a pg_dump (custom format) read from stdin.
# Called by deploy/scripts/restore.sh, which first takes a pre-restore backup:
#   /opt/styler/restore-db.sh < backup.dump
#
# The dump is restored into a fresh database while the API keeps running. Only then is
# the API stopped and the two databases swapped by renaming them, in one transaction.
# This works even when the live schema is newer than the dump (restoring an older backup
# after a migration), which `pg_restore --clean` does not handle. The replaced database
# is kept as <POSTGRES_DB>_before_restore_<time>; drop it once the restore is checked.
#
# The settings come from the release folder this script is in (/opt/styler/restore-db.sh
# points into the running release).
set -euo pipefail
release=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")

while IFS= read -r line || [[ -n $line ]]; do
  [[ $line =~ ^(POSTGRES_USER|POSTGRES_DB)=(.*)$ ]] && declare "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"
done <"$release/.env.prod"
: "${POSTGRES_USER:?missing in .env.prod}" "${POSTGRES_DB:?missing in .env.prod}"

incoming="${POSTGRES_DB}_incoming"
previous="${POSTGRES_DB}_before_restore_$(date -u +%Y%m%d%H%M%S)"
# No -i: an attached stdin would swallow the dump meant for pg_restore below.
db() { docker exec styler-db "$@"; }

echo "restoring into $incoming"
db dropdb -U "$POSTGRES_USER" --if-exists "$incoming"
db createdb -U "$POSTGRES_USER" "$incoming"
# The only command that reads stdin: the dump.
if ! docker exec -i styler-db pg_restore -U "$POSTGRES_USER" -d "$incoming" \
  --no-owner --no-privileges --exit-on-error; then
  db dropdb -U "$POSTGRES_USER" --if-exists "$incoming"
  echo "restore failed: the live database was not touched" >&2
  exit 1
fi

echo "stopping the API and swapping the databases"
"$release/dc" stop api
db psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 --single-transaction \
  -c "ALTER DATABASE \"$POSTGRES_DB\" RENAME TO \"$previous\"" \
  -c "ALTER DATABASE \"$incoming\" RENAME TO \"$POSTGRES_DB\""
"$release/dc" up -d --wait --wait-timeout 90 api
echo "restored; the replaced database is kept as $previous"
