/**
 * The two stacks. A stack lives in one region, and CloudFront only takes certificates
 * from us-east-1, so two is the fewest possible:
 *
 * | Stack               | Region     | Contents                                          |
 * |---------------------|------------|---------------------------------------------------|
 * | `Styler`            | AWS_REGION | the buckets, the server (and its IAM user), budget |
 * | `Styler-CloudFront` | us-east-1  | the certificate and the two distributions          |
 *
 * `Styler` holds the data (images, backups, the server with the database), so it has
 * termination protection, and its buckets, server and static IP are kept even if the
 * stack is deleted.
 */
import { Stack, type StackProps } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { Budget } from "./budget.ts";
import { Certificate } from "./certificate.ts";
import type { StylerConfig } from "./config.ts";
import { Frontend } from "./frontend.ts";
import { Server } from "./server.ts";
import { Storage } from "./storage.ts";

export interface StylerStackProps extends StackProps {
  config: StylerConfig;
}

export class MainStack extends Stack {
  constructor(scope: Construct, id: string, { config, ...stackProps }: StylerStackProps) {
    super(scope, id, { ...stackProps, terminationProtection: true });
    new Storage(this, "Storage", { config });
    new Server(this, "Server", { config });
    new Budget(this, "Budget", { config });
  }
}

export class CloudFrontStack extends Stack {
  constructor(scope: Construct, id: string, { config, ...stackProps }: StylerStackProps) {
    super(scope, id, stackProps);
    const { certificate } = new Certificate(this, "Certificate", { config });
    new Frontend(this, "Frontend", { config, certificate });
  }
}
