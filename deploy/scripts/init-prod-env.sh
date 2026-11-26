#!/bin/bash
# Creates deploy/.env.prod from deploy/.env.prod.example (if it does not exist yet) and
# fills every empty generated secret: the database password and the two CloudFront
# origin secrets. Safe to run again: a secret that already has a value is kept.
#
#   deploy/scripts/init-prod-env.sh
#
# Then fill in section 1 of deploy/.env.prod by hand.
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

if [[ ! -f $PROD_ENV ]]; then
  (umask 077 && cp "$DEPLOY_DIR/.env.prod.example" "$PROD_ENV")
  echo "created $PROD_ENV"
fi
chmod 600 "$PROD_ENV"

for name in "${GENERATED_SECRETS[@]}"; do
  if grep -q "^$name=$" "$PROD_ENV"; then
    # Hex only: safe in a URL, a Caddyfile and an env file without quoting.
    sed -i "s/^$name=$/$name=$(openssl rand -hex 32)/" "$PROD_ENV"
    echo "generated $name"
  fi
done

load_env "$PROD_ENV"
missing=()
for name in AWS_ACCOUNT_ID AWS_PROFILE DOMAIN ADMIN_IP SSH_KEY_PATH ALERT_EMAIL POSTGRES_USER POSTGRES_DB \
  S3_ACCESS_KEY_ID S3_SECRET_ACCESS_KEY; do
  [[ -n ${!name:-} ]] || missing+=("$name")
done
if ((${#missing[@]})); then
  echo "still empty in $PROD_ENV: ${missing[*]}"
  echo "(S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY come after the first cdk deploy)"
fi
