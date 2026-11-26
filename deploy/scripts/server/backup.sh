#!/bin/bash
# Dumps the database and uploads it to the backups bucket. On the server:
#   /opt/styler/backup.sh nightly       # from cron, every night
#   /opt/styler/backup.sh pre-deploy    # from release.sh, before every migration
#   /opt/styler/backup.sh pre-restore   # from deploy/scripts/restore.sh, before replacing the data
#
# The file is s3://<backups bucket>/<label>/styler-<UTC time>.dump (pg_dump's custom
# format, already compressed). The bucket deletes files after 30 days. The server's key
# may only add files: listing, reading and restoring use Qusai's own credentials
# (deploy/scripts/restore.sh). The last 7 dumps of each label also stay in /opt/styler/backups.
#
# The settings come from the release folder this script is in (/opt/styler/backup.sh
# points into the running release).
set -euo pipefail
release=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
cd /opt/styler

label=${1:?usage: backup.sh nightly|pre-deploy|pre-restore}
[[ $label =~ ^[a-z-]+$ ]] || { echo "bad label: $label" >&2; exit 1; }

# The settings file is data: read KEY=VALUE lines, never run it.
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line =~ ^([A-Z_][A-Z0-9_]*)=(.*)$ ]] && declare "${BASH_REMATCH[1]}=${BASH_REMATCH[2]}"
done <"$release/.env.prod"
: "${BACKUP_BUCKET:?missing in .env.prod}" "${S3_REGION:?}" "${S3_ACCESS_KEY_ID:?}" "${S3_SECRET_ACCESS_KEY:?}"

name="$label/styler-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
mkdir -p "backups/$label"
docker exec styler-db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' >"backups/$name.part"
mv "backups/$name.part" "backups/$name"

# The AWS CLI image, pinned. The key goes in through the environment, not the command line.
export AWS_ACCESS_KEY_ID=$S3_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY=$S3_SECRET_ACCESS_KEY AWS_DEFAULT_REGION=$S3_REGION
docker run --rm -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
  -v /opt/styler/backups:/backups:ro amazon/aws-cli:2.42.1 \
  s3 cp --only-show-errors "/backups/$name" "s3://$BACKUP_BUCKET/$name"

find "backups/$label" -name '*.dump' -printf '%T@ %p\n' | sort -rn | tail -n +8 | cut -d' ' -f2- |
  xargs -r -d '\n' rm --
echo "$(date -u +%FT%TZ) backup $name uploaded ($(du -h "backups/$name" | cut -f1))"
