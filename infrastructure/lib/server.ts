/**
 * The server: one Lightsail instance (1 GB, x86) running Caddy, the API and PostgreSQL
 * with Docker Compose, a static IP, and the firewall:
 * - 443 open to the world (CloudFront, and Let's Encrypt's TLS-ALPN check for Caddy).
 * - 22 open to Qusai's IPv4 only.
 * - nothing else: no 80, no 5432 (the database is reached through an SSH tunnel).
 *
 * Plus the IAM user whose key the server keeps in its env file (Lightsail has no IAM
 * roles). It can touch the images bucket's tmp/ and media/ and add backups, nothing else.
 */
import { readFileSync } from "node:fs";
import { RemovalPolicy } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lightsail from "aws-cdk-lib/aws-lightsail";
import { Construct } from "constructs";
import { output, type StylerConfig } from "./config.ts";

/** Lightsail's 1 GB x86 plan with a public IPv4 (7 USD a month). Check the id with
 * `aws lightsail get-bundles --region eu-west-1` before the first deploy. */
export const SERVER_BUNDLE_ID = "micro_3_0";
const SERVER_BLUEPRINT_ID = "ubuntu_24_04";
const SERVER_INSTANCE_NAME = "styler-server";
/** The IAM user whose access key the server keeps (created by hand, see the README). */
const SERVER_USER_NAME = "styler-server";

export interface ServerProps {
  config: StylerConfig;
}

/** The first-boot script with the SSH key filled in. */
function serverUserData(sshPublicKey: string): string {
  const template = readFileSync(new URL("./server-init.sh", import.meta.url), "utf8");
  const placeholder = "SSH_PUBLIC_KEY='__SSH_PUBLIC_KEY__'";
  if (!template.includes(placeholder)) throw new Error("server-init.sh lost its key placeholder");
  return template.replace(placeholder, `SSH_PUBLIC_KEY='${sshPublicKey}'`);
}

export class Server extends Construct {
  constructor(scope: Construct, id: string, props: ServerProps) {
    super(scope, id);
    const { config } = props;

    const instance = new lightsail.CfnInstance(this, "Instance", {
      instanceName: SERVER_INSTANCE_NAME,
      blueprintId: SERVER_BLUEPRINT_ID,
      bundleId: SERVER_BUNDLE_ID,
      availabilityZone: `${config.region}a`,
      userData: serverUserData(config.sshPublicKey),
      networking: {
        ports: [
          {
            fromPort: 443,
            toPort: 443,
            protocol: "tcp",
            cidrs: ["0.0.0.0/0"],
            ipv6Cidrs: ["::/0"],
          },
          // IPv4 only, and only Qusai's address. No IPv6 entry: SSH is closed over IPv6.
          { fromPort: 22, toPort: 22, protocol: "tcp", cidrs: [config.adminCidr] },
        ],
      },
    });
    // Holds the database: if a change ever forces a replacement, keep the old server.
    instance.applyRemovalPolicy(RemovalPolicy.RETAIN);

    const staticIp = new lightsail.CfnStaticIp(this, "StaticIp", {
      staticIpName: `${SERVER_INSTANCE_NAME}-ip`,
      attachedTo: instance.ref,
    });
    staticIp.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // The server's key. Created by hand with the AWS CLI (see infrastructure/README.md),
    // so the secret never sits in a CloudFormation template or output.
    const user = new iam.User(this, "ServerUser", { userName: SERVER_USER_NAME });
    const images = `arn:aws:s3:::${config.bucketNames.images}`;
    const backups = `arn:aws:s3:::${config.bucketNames.backups}`;
    new iam.Policy(this, "ServerPolicy", {
      policyName: "styler-server-storage",
      users: [user],
      statements: [
        // Without ListBucket, S3 answers 403 instead of 404 for a missing object, and an
        // expired upload looks like a broken key (see backend/README.md).
        new iam.PolicyStatement({
          sid: "ImagesList",
          actions: ["s3:ListBucket"],
          resources: [images],
        }),
        new iam.PolicyStatement({
          sid: "ImagesReadWrite",
          actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
          resources: [`${images}/tmp/*`, `${images}/media/*`],
        }),
        // Write only: the server cannot list, read or delete old backups, so a stolen
        // key cannot wipe them. Restoring uses Qusai's own credentials.
        new iam.PolicyStatement({
          sid: "BackupsAdd",
          actions: ["s3:PutObject"],
          resources: [`${backups}/*`],
        }),
      ],
    });

    output(this, "StaticIpAddress", staticIp.attrIpAddress);
    output(this, "InstanceName", SERVER_INSTANCE_NAME);
    output(this, "ServerUserName", user.userName);
  }
}
