#!/bin/bash
# Builds one app and publishes it to its bucket, then clears CloudFront's cache.
#
#   deploy/scripts/deploy-frontend.sh storefront
#   deploy/scripts/deploy-frontend.sh admin
#
# Hashed files under assets/ are cached for a year (their names change with every
# build); everything else (index.html, the manifest, icons) is revalidated on every
# visit. Old assets are not deleted, so a page opened before the deploy keeps working.
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

app=${1:-}
case $app in
  storefront) prefix=Storefront ;;
  admin) prefix=Admin ;;
  *) die "usage: deploy/scripts/deploy-frontend.sh storefront|admin" ;;
esac

load_prod_env
require_clean frontend

step "Reading the stacks' outputs"
bucket=$(main_output "${prefix}BucketName")
distribution=$(stack_output "$CLOUDFRONT_STACK" "${prefix}DistributionId" "$CLOUDFRONT_REGION")
echo "bucket $bucket, distribution $distribution"

step "Building $app ($(git -C "$REPO_ROOT" rev-parse --short HEAD))"
corepack pnpm --dir "$REPO_ROOT/frontend" install --frozen-lockfile
corepack pnpm --dir "$REPO_ROOT/frontend" --filter "@styler/$app" build
dist="$REPO_ROOT/frontend/$app/dist"
[[ -f $dist/index.html ]] || die "$dist/index.html is missing after the build"

step "Uploading to s3://$bucket"
if [[ -d $dist/assets ]]; then
  aws s3 sync "$dist/assets" "s3://$bucket/assets" --region "$AWS_REGION" --only-show-errors \
    --cache-control "public, max-age=31536000, immutable"
fi
aws s3 sync "$dist" "s3://$bucket" --region "$AWS_REGION" --only-show-errors \
  --exclude "assets/*" --delete --cache-control "no-cache"

step "Clearing CloudFront's cache"
aws cloudfront create-invalidation --distribution-id "$distribution" --paths "/*" \
  --query "Invalidation.Id" --output text

echo
echo "Published $app. The invalidation takes a minute or two."
