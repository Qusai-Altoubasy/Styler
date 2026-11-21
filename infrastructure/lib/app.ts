/**
 * Builds both stacks from one config, so the CLI entry point and the tests create
 * exactly the same app.
 */
import { App, Tags } from "aws-cdk-lib";
import { CLOUDFRONT_REGION, PROJECT_TAG, STACK_NAMES, type StylerConfig } from "./config.ts";
import { CloudFrontStack, MainStack } from "./stacks.ts";

export function buildApp(config: StylerConfig, app = new App()) {
  const main = new MainStack(app, STACK_NAMES.main, {
    env: { account: config.account, region: config.region },
    config,
  });
  const cloudfront = new CloudFrontStack(app, STACK_NAMES.cloudfront, {
    env: { account: config.account, region: CLOUDFRONT_REGION },
    config,
  });
  // The distributions read the buckets by name, so the order has to be stated.
  cloudfront.addStackDependency(main);

  // On the stacks and on every resource in them that takes tags. The few that take none
  // (CloudFront functions, policies and origin access controls, bucket policies) have
  // "styler" in their names instead.
  Tags.of(app).add(PROJECT_TAG.key, PROJECT_TAG.value);

  return { app, main, cloudfront };
}
