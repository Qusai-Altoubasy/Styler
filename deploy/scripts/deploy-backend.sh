#!/bin/bash
# Deploys the API (and the server's compose file, Caddyfile and scripts) from Qusai's
# machine. No registry and no CI:
#
#   deploy/scripts/deploy-backend.sh            release, unless nothing changed
#   deploy/scripts/deploy-backend.sh --force    release even if the running one is identical
#
# 1. Refuses uncommitted changes under backend/ and deploy/: a deploy is a commit.
# 2. Builds the prod image for linux/amd64, tagged with the short commit hash.
# 3. Sends the image: docker save | gzip | ssh docker load (skipped if already there).
# 4. Sends a new release folder, /opt/styler/releases/<UTC time>-<commit hash>/, with
#    the server's settings, the compose file, the Caddyfile and the server scripts. The
#    running release's files are never touched.
# 5. Runs release.sh from that folder: pg_dump, alembic upgrade head as its own step,
#    start, /health check, automatic rollback to the running release with its own
#    files, keep the last two releases. If every file is the same as the running
#    release's (same commit, same settings), it stops there and restarts nothing.
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

FORCE=${1:-}
[[ -z $FORCE || $FORCE == --force ]] || die "usage: deploy/scripts/deploy-backend.sh [--force]"

load_prod_env
require_secret "${GENERATED_SECRETS[@]}"
[[ ${ENVIRONMENT:-} == production ]] || die "ENVIRONMENT must be production in $PROD_ENV"

require_clean backend deploy
TAG=$(git -C "$REPO_ROOT" rev-parse --short HEAD)
IMAGE="styler-api:$TAG"

step "Reading the stacks' outputs"
S3_BUCKET=$(main_output ImagesBucketName)
BACKUP_BUCKET=$(main_output BackupsBucketName)
SERVER_IP=$(main_output StaticIpAddress)
echo "server $SERVER_IP, release $TAG"
# The derived server settings, read by name through SERVER_ENV_KEYS (lib/common.sh).
S3_REGION=$AWS_REGION
export S3_BUCKET S3_REGION BACKUP_BUCKET
require "${SERVER_ENV_KEYS[@]}"

step "Building $IMAGE"
docker build --platform linux/amd64 --target prod --tag "$IMAGE" "$REPO_ROOT/backend"

step "Sending $IMAGE"
if server_ssh "docker image inspect $IMAGE >/dev/null 2>&1"; then
  echo "already on the server"
else
  docker save "$IMAGE" | gzip | server_ssh "gunzip | docker load"
fi

RELEASE="$(date -u +%Y%m%dT%H%M%SZ)-$TAG"
RELEASE_DIR="/opt/styler/releases/$RELEASE"
step "Sending the release folder $RELEASE"
work=$(mktemp -d) # mode 700: only you can read the settings written here
trap 'rm -rf "$work"' EXIT
# Only what the server needs: no AWS account id, profile, SSH key path or e-mail.
{
  echo "# Written by deploy/scripts/deploy-backend.sh from deploy/.env.prod. Do not edit on the server."
  for key in "${SERVER_ENV_KEYS[@]}"; do
    printf '%s=%s\n' "$key" "${!key}"
  done
} >"$work/.env.prod"
echo "API_IMAGE_TAG=$TAG" >"$work/release.env"
cp "$DEPLOY_DIR/compose.prod.yaml" "$DEPLOY_DIR/Caddyfile" "$SCRIPTS_DIR"/server/* "$work/"
# One archive into a new folder; umask 077 keeps the settings and the folder private.
tar -C "$work" -czf - . |
  server_ssh "umask 077 && mkdir -p /opt/styler/releases && mkdir $RELEASE_DIR && tar -xzf - -C $RELEASE_DIR"

step "Releasing on the server"
server_ssh "$RELEASE_DIR/release.sh $FORCE"
