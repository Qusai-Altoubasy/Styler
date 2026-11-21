#!/bin/bash
# Deploys the API (and the server's compose file, Caddyfile and scripts) from Qusai's
# machine. No registry and no CI:
#
#   deploy/deploy-backend.sh
#
# 1. Refuses uncommitted changes under backend/ and deploy/: a deploy is a commit.
# 2. Builds the prod image for linux/amd64, tagged with the short commit hash.
# 3. Copies the server's settings and files to /opt/styler/.
# 4. Sends the image: docker save | gzip | ssh docker load (skipped if already there).
# 5. Runs /opt/styler/release.sh on the server: pg_dump, alembic upgrade head as its
#    own step, start, /health check, automatic rollback, keep the last two images.
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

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

step "Copying the server's settings and files"
work=$(mktemp -d) # mode 700: only you can read the settings written here
trap 'rm -rf "$work"' EXIT
# Only what the server needs: no AWS account id, profile, SSH key path or e-mail.
{
  echo "# Written by deploy/deploy-backend.sh from deploy/.env.prod. Do not edit on the server."
  for key in "${SERVER_ENV_KEYS[@]}"; do
    printf '%s=%s\n' "$key" "${!key}"
  done
} >"$work/.env.prod"
# upload SOURCE NAME MODE: written in place (same inode), so the Caddyfile that is
# bind-mounted into the running container sees the new content.
upload() {
  server_ssh "umask 077 && cat >/opt/styler/$2 && chmod $3 /opt/styler/$2" <"$1"
}
upload "$work/.env.prod" .env.prod 600
upload "$DEPLOY_DIR/compose.prod.yaml" compose.prod.yaml 644
upload "$DEPLOY_DIR/Caddyfile" Caddyfile 644
for script in "$DEPLOY_DIR"/server/*; do
  upload "$script" "$(basename "$script")" 755
done

step "Sending $IMAGE"
if server_ssh "docker image inspect $IMAGE >/dev/null 2>&1"; then
  echo "already on the server"
else
  docker save "$IMAGE" | gzip | server_ssh "gunzip | docker load"
fi

step "Releasing on the server"
server_ssh "/opt/styler/release.sh $TAG"
