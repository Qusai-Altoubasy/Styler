#!/bin/bash
# Restores a backup from the backups bucket, with Qusai's own AWS credentials (the
# server's key cannot read backups).
#
#   deploy/scripts/restore.sh list                  the backups in the bucket, newest last
#   deploy/scripts/restore.sh local [KEY]           into a scratch database in the local dev PostgreSQL
#   deploy/scripts/restore.sh drop-local            delete that scratch database
#   deploy/scripts/restore.sh server [KEY]          REPLACE the production database (asks first)
#
# KEY is a path in the bucket, e.g. nightly/styler-2027-01-31T003000Z.dump; without it,
# the newest nightly backup is used.
#
# `local` is for testing a risky migration on real data and for checking the backups
# themselves. The copy holds customer data: it stays on this machine, and is deleted
# with `drop-local` after the test.
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

usage() { die "usage: deploy/scripts/restore.sh list | local [KEY] | drop-local | server [KEY]"; }
command=${1:-}
key=${2:-}

# use_backups: the production settings and the backups bucket. Only the commands that
# touch AWS call it, so `drop-local` works even without an AWS session.
use_backups() {
  load_prod_env
  bucket=$(main_output BackupsBucketName)
}

# backup_key: KEY if given, else the newest nightly backup. Sets `key`; called on its
# own line so that a failure stops the script (set -e ignores failures inside arguments).
backup_key() {
  [[ -n $key ]] || key=$(newest_nightly)
}

newest_nightly() {
  local newest
  newest=$(aws s3api list-objects-v2 --region "$AWS_REGION" --bucket "$bucket" --prefix nightly/ \
    --query "sort_by(Contents, &LastModified)[-1].Key" --output text)
  [[ -n $newest && $newest != None ]] || die "no nightly backup in s3://$bucket"
  printf '%s' "$newest"
}

# download KEY: into a private temporary folder, deleted when the script ends.
download() {
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  dump="$work/backup.dump"
  step "Downloading s3://$bucket/$1"
  aws s3 cp --region "$AWS_REGION" --only-show-errors "s3://$bucket/$1" "$dump"
}

# db ARGS...: a command in the local dev database container (compose.dev.yaml).
db() { docker exec styler-db "$@"; }

# The local dev database: same container name as in compose.dev.yaml.
local_db() {
  load_env "$DEPLOY_DIR/.env.dev"
  require POSTGRES_USER POSTGRES_DB
  scratch="${POSTGRES_DB}_restore"
  docker inspect styler-db >/dev/null 2>&1 || die "the local styler-db container is not running (compose.dev.yaml)"
}

case $command in
  list)
    use_backups
    aws s3 ls --region "$AWS_REGION" --recursive "s3://$bucket/"
    ;;

  local)
    local_db
    use_backups
    backup_key
    download "$key"
    step "Restoring into the local database $scratch"
    db dropdb -U "$POSTGRES_USER" --if-exists "$scratch"
    db createdb -U "$POSTGRES_USER" "$scratch"
    # The only command that reads stdin: the dump.
    docker exec -i styler-db pg_restore -U "$POSTGRES_USER" -d "$scratch" \
      --no-owner --no-privileges --exit-on-error <"$dump"
    db psql -U "$POSTGRES_USER" -d "$scratch" -Atc \
      "select 'orders: ' || count(*) from orders union all select 'products: ' || count(*) from products"
    cat <<MSG

Restored into $scratch. To try the migrations on it, run alembic with DATABASE_URL
pointing at $scratch instead of $POSTGRES_DB, e.g.
  docker compose --env-file deploy/.env.dev -f deploy/compose.dev.yaml run --rm \\
    -e DATABASE_URL=<DATABASE_URL from .env.dev, ending in /$scratch> api alembic upgrade head
It holds customer data: delete it afterwards with  deploy/scripts/restore.sh drop-local
MSG
    ;;

  drop-local)
    local_db
    db dropdb -U "$POSTGRES_USER" --if-exists "$scratch"
    echo "dropped $scratch"
    ;;

  server)
    use_backups
    SERVER_IP=$(main_output StaticIpAddress)
    backup_key
    cat <<MSG
This REPLACES the production database on $SERVER_IP with
  s3://$bucket/$key
Every order since that backup is lost (a pre-restore backup is taken first, and
the replaced database is kept on the server). The API stops for a few seconds.
MSG
    read -r -p "Type the domain ($DOMAIN) to go on: " answer
    [[ $answer == "$DOMAIN" ]] || die "cancelled"
    download "$key"
    step "Backing up the current database first"
    server_ssh "/opt/styler/backup.sh pre-restore"
    step "Restoring into a fresh database, then swapping it in"
    server_ssh "/opt/styler/restore-db.sh" <"$dump"
    cat <<MSG
Restored $key.
The database now has that backup's schema. If migrations ran after it was taken,
bring it up to date with:  deploy/scripts/deploy-backend.sh --force
MSG
    ;;

  *) usage ;;
esac
