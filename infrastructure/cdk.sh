#!/bin/bash
# Runs the CDK CLI with the settings and AWS profile from deploy/.env.prod, e.g.
#   infrastructure/cdk.sh diff
#   infrastructure/cdk.sh deploy Styler
source "$(dirname "${BASH_SOURCE[0]}")/../deploy/scripts/lib/common.sh"
load_prod_env
cd "$REPO_ROOT/infrastructure"
STYLER_ENV_FILE="$PROD_ENV" exec corepack pnpm exec cdk "$@"
