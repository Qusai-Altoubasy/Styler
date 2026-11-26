# shellcheck shell=bash
# Shared helpers for the scripts in deploy/ and infrastructure/cdk.sh. Sourced, not run.
#
# Every production value comes from deploy/.env.prod (or STYLER_ENV_FILE). Values that
# only exist after `cdk deploy` (bucket names, the server's IP, distribution ids) are
# read from the stacks' outputs, so nobody copies them by hand.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
DEPLOY_DIR="$REPO_ROOT/deploy"
# shellcheck disable=SC2034  # used by deploy-backend.sh and check.sh
SCRIPTS_DIR="$DEPLOY_DIR/scripts"
PROD_ENV="${STYLER_ENV_FILE:-$DEPLOY_DIR/.env.prod}"

# Stack names, and the region of the CloudFront stack (infrastructure/lib/config.ts).
# shellcheck disable=SC2034  # used by the scripts that source this file
readonly MAIN_STACK=Styler CLOUDFRONT_STACK=Styler-CloudFront CLOUDFRONT_REGION=us-east-1

# The server's settings (.env.prod in each release folder), written by deploy-backend.sh. The only
# list of them: compose.prod.yaml and the server scripts may use these and nothing else,
# which check.sh enforces. S3_BUCKET, S3_REGION, BACKUP_BUCKET and ORIGIN_DOMAIN are
# derived; the rest come from deploy/.env.prod as they are.
# shellcheck disable=SC2034  # used by deploy-backend.sh and check.sh
readonly SERVER_ENV_KEYS=(
  POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB POSTGRES_INITDB_ARGS
  ENVIRONMENT CLIENT_IP_HEADER
  S3_BUCKET S3_REGION S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY BACKUP_BUCKET
  ORIGIN_DOMAIN STOREFRONT_ORIGIN_SECRET ADMIN_ORIGIN_SECRET
)

# The secrets init-prod-env.sh generates and deploy-backend.sh checks.
# shellcheck disable=SC2034  # used by init-prod-env.sh and deploy-backend.sh
readonly GENERATED_SECRETS=(POSTGRES_PASSWORD STOREFRONT_ORIGIN_SECRET ADMIN_ORIGIN_SECRET)

die() {
  printf 'error: %b\n' "$*" >&2
  exit 1
}

step() {
  printf '\n==> %s\n' "$*"
}

# load_env FILE: exports its KEY=VALUE lines. The file is read as data, never run as
# shell code, so a value can hold any character.
load_env() {
  local file=$1 line key value
  [[ -f $file ]] || die "$file not found: run deploy/scripts/init-prod-env.sh"
  while IFS= read -r line || [[ -n $line ]]; do
    [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
    [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || die "$file: not a KEY=VALUE line: ${line:0:40}"
    key=${BASH_REMATCH[1]}
    value=${BASH_REMATCH[2]}
    if [[ $value =~ ^\"(.*)\"$ || $value =~ ^\'(.*)\'$ ]]; then
      value=${BASH_REMATCH[1]}
    fi
    export "$key=$value"
  done <"$file"
}

# require NAME...: stops if any of the variables is empty.
require() {
  local name
  for name; do
    [[ -n ${!name:-} ]] || die "$name is empty in $PROD_ENV"
  done
}

# require_secret NAME...: 64 hex characters, as written by init-prod-env.sh.
require_secret() {
  local name
  for name; do
    [[ ${!name:-} =~ ^[0-9a-f]{64}$ ]] || die "$name in $PROD_ENV is not a generated secret: run deploy/scripts/init-prod-env.sh"
  done
}

# load_prod_env: reads deploy/.env.prod and derives the names built from DOMAIN.
load_prod_env() {
  load_env "$PROD_ENV"
  require AWS_ACCOUNT_ID AWS_PROFILE AWS_REGION DOMAIN
  export AWS_PROFILE
  ORIGIN_DOMAIN="origin.$DOMAIN"
  export ORIGIN_DOMAIN
}

# require_clean PATH...: refuses to go on with uncommitted or untracked files under
# the paths, so what is deployed is exactly a commit.
require_clean() {
  local dirty
  dirty=$(git -C "$REPO_ROOT" status --porcelain --untracked-files=all -- "$@")
  [[ -z $dirty ]] || die "commit or remove these changes first:\n$dirty"
}

# stack_output STACK KEY REGION: one output of a deployed stack.
stack_output() {
  local value
  value=$(aws cloudformation describe-stacks --region "$3" --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text) ||
    die "cannot read stack $1 in $3 (is it deployed, and is AWS_PROFILE=$AWS_PROFILE logged in?)"
  [[ -n $value && $value != None ]] || die "stack $1 has no output $2"
  printf '%s' "$value"
}

# main_output KEY: an output of the Styler stack (buckets and server), in AWS_REGION.
main_output() {
  stack_output "$MAIN_STACK" "$1" "$AWS_REGION"
}

# ssh_key_path: SSH_KEY_PATH with ~ expanded; relative paths are relative to the env file.
ssh_key_path() {
  require SSH_KEY_PATH
  local path=${SSH_KEY_PATH/#\~/$HOME}
  [[ $path == /* ]] || path="$(dirname "$PROD_ENV")/$path"
  [[ -f $path ]] || die "SSH key $path not found"
  printf '%s' "$path"
}

# server_ssh ARGS...: runs a command on the server as ubuntu. SERVER_IP must be set.
server_ssh() {
  local key
  # Its own line, with an explicit exit: a failure inside $(...) used as an argument, or
  # in a function called from an `if`, would not stop the script under set -e.
  key=$(ssh_key_path) || exit 1
  ssh -i "$key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=15 "ubuntu@$SERVER_IP" "$@"
}
