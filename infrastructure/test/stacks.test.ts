/**
 * Checks the security and cost properties of every stack against the placeholder
 * config. No AWS account is needed: these run on the synthesized templates.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../lib/app.ts";
import {
  CLOUDFRONT_REGION,
  loadConfig,
  ORIGIN_SECRET_HEADER,
  PROJECT_TAG,
  STACK_NAMES,
  type StylerConfig,
} from "../lib/config.ts";
import { SERVER_BUNDLE_ID } from "../lib/server.ts";

const FIXTURE = resolve(import.meta.dirname, "fixtures/placeholder.env");

let config: StylerConfig;
let app: ReturnType<typeof buildApp>;
/** The Styler stack (buckets, server, budget). */
let main: Template;
/** The Styler-CloudFront stack (certificate, distributions). */
let cloudfront: Template;

beforeAll(() => {
  config = loadConfig(FIXTURE);
  app = buildApp(config);
  main = Template.fromStack(app.main);
  cloudfront = Template.fromStack(app.cloudfront);
});

function bucketProps(name: string) {
  const buckets = main.findResources("AWS::S3::Bucket", { Properties: { BucketName: name } });
  const [bucket] = Object.values(buckets);
  expect(bucket, name).toBeDefined();
  return bucket.Properties;
}

describe("stacks", () => {
  it("has two: Styler in AWS_REGION, and Styler-CloudFront in us-east-1 for the certificate", () => {
    expect(app.app.node.children.filter((c) => c instanceof Stack).map((c) => (c as Stack).stackName)).toEqual([
      "Styler",
      "Styler-CloudFront",
    ]);
    expect(app.main.region).toBe(config.region);
    expect(app.cloudfront.region).toBe(CLOUDFRONT_REGION);
    expect(app.cloudfront.dependencies).toContain(app.main);
  });

  it("protects the stack that holds data from deletion", () => {
    expect(app.main.terminationProtection).toBe(true);
  });

  it("keeps the output names the deploy scripts read", () => {
    expect(Object.keys(main.toJSON().Outputs).sort()).toEqual([
      "AdminBucketName",
      "BackupsBucketName",
      "ImagesBucketName",
      "InstanceName",
      "ServerUserName",
      "StaticIpAddress",
      "StorefrontBucketName",
    ]);
    expect(Object.keys(cloudfront.toJSON().Outputs).sort()).toEqual([
      "AdminDistributionDomainName",
      "AdminDistributionId",
      "CertificateArn",
      "StorefrontDistributionDomainName",
      "StorefrontDistributionId",
    ]);
  });
});

describe("names the deploy scripts and Caddyfile share with this code", () => {
  const deployFile = (name: string) => readFileSync(resolve(import.meta.dirname, "../../deploy", name), "utf8");

  it("uses the same stack names and CloudFront region in deploy/scripts/lib/common.sh", () => {
    const common = deployFile("scripts/lib/common.sh");
    expect(common).toContain(`MAIN_STACK=${STACK_NAMES.main} `);
    expect(common).toContain(`CLOUDFRONT_STACK=${STACK_NAMES.cloudfront} `);
    expect(common).toContain(`CLOUDFRONT_REGION=${CLOUDFRONT_REGION}`);
    expect(common).toContain(`ORIGIN_DOMAIN="${config.originDomain.replace(config.domain, "$DOMAIN")}"`);
  });

  it("reads only outputs that exist", () => {
    const outputs = {
      main: Object.keys(main.toJSON().Outputs),
      cloudfront: Object.keys(cloudfront.toJSON().Outputs),
    };
    const scripts = ["deploy-backend.sh", "deploy-frontend.sh", "restore.sh"].map((f) => deployFile(`scripts/${f}`)).join("\n");
    // ${prefix} in deploy-frontend.sh is Storefront or Admin.
    const expand = (key: string) =>
      key.includes("${prefix}") ? ["Storefront", "Admin"].map((p) => key.replace("${prefix}", p)) : [key];
    const read = (pattern: RegExp) => [...scripts.matchAll(pattern)].flatMap((m) => expand(m[1]));

    const mainKeys = read(/main_output "?([\w${}]+)"?\)/g);
    const cloudfrontKeys = read(/stack_output "\$CLOUDFRONT_STACK" "?([\w${}]+)"?/g);
    expect(mainKeys.length).toBeGreaterThan(0);
    expect(cloudfrontKeys.length).toBeGreaterThan(0);
    for (const key of mainKeys) expect(outputs.main, key).toContain(key);
    for (const key of cloudfrontKeys) expect(outputs.cloudfront, key).toContain(key);
  });

  it("checks the same secret header in the Caddyfile", () => {
    const caddyfile = deployFile("Caddyfile");
    expect(caddyfile).toContain(`header_up -${ORIGIN_SECRET_HEADER}`);
    expect(caddyfile.match(/\{http\.request\.header\.([\w-]+)\}/g)).toEqual([
      `{http.request.header.${ORIGIN_SECRET_HEADER}}`,
      `{http.request.header.${ORIGIN_SECRET_HEADER}}`,
    ]);
  });
});

describe("styler on everything", () => {
  /** Resource types CloudFormation cannot tag, and the property that names them. */
  const UNTAGGABLE: Record<string, string> = {
    "AWS::CloudFront::Function": "Name",
    "AWS::CloudFront::OriginRequestPolicy": "OriginRequestPolicyConfig.Name",
    "AWS::CloudFront::ResponseHeadersPolicy": "ResponseHeadersPolicyConfig.Name",
    "AWS::CloudFront::OriginAccessControl": "OriginAccessControlConfig.Name",
    "AWS::Lightsail::StaticIp": "StaticIpName",
    "AWS::IAM::Policy": "PolicyName",
    // Part of its bucket, whose name starts with styler-.
    "AWS::S3::BucketPolicy": "",
  };
  const get = (obj: Record<string, unknown>, path: string) =>
    path.split(".").reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], obj);

  it("tags every taggable resource project=styler and names the rest styler-*", () => {
    const tag = { Key: PROJECT_TAG.key, Value: PROJECT_TAG.value };
    for (const [stack, template] of Object.entries({ main, cloudfront })) {
      for (const [id, resource] of Object.entries(template.toJSON().Resources as Record<string, any>)) {
        const where = `${stack}/${id} (${resource.Type})`;
        const props = resource.Properties ?? {};
        if (resource.Type === "AWS::CDK::Metadata") continue;
        if (resource.Type === "AWS::Budgets::Budget") {
          expect(props.ResourceTags, where).toContainEqual(tag);
        } else if (resource.Type in UNTAGGABLE) {
          const path = UNTAGGABLE[resource.Type];
          if (path) expect(String(get(props, path)).toLowerCase(), where).toContain("styler");
        } else {
          expect(props.Tags, where).toContainEqual(tag);
        }
      }
    }
  });
});

describe("storage", () => {
  it("creates four private buckets that survive a stack deletion", () => {
    main.resourceCountIs("AWS::S3::Bucket", 4);
    for (const name of Object.values(config.bucketNames)) {
      expect(bucketProps(name).PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
    }
    const buckets = main.findResources("AWS::S3::Bucket");
    for (const bucket of Object.values(buckets)) expect(bucket.DeletionPolicy).toBe("Retain");
  });

  it("deletes unsaved uploads in tmp/ after one day", () => {
    const rules = bucketProps(config.bucketNames.images).LifecycleConfiguration.Rules;
    expect(rules).toContainEqual(
      expect.objectContaining({ Prefix: "tmp/", ExpirationInDays: 1, Status: "Enabled" }),
    );
    // Nothing expires media/.
    for (const rule of rules) if (rule.ExpirationInDays) expect(rule.Prefix).toBe("tmp/");
  });

  it("allows browser uploads from the admin domain only", () => {
    expect(bucketProps(config.bucketNames.images).CorsConfiguration.CorsRules).toEqual([
      expect.objectContaining({ AllowedOrigins: ["https://admin.example.com"], AllowedMethods: ["POST"] }),
    ]);
    for (const name of [config.bucketNames.storefront, config.bucketNames.admin, config.bucketNames.backups]) {
      expect(bucketProps(name).CorsConfiguration).toBeUndefined();
    }
  });

  it("deletes backups after 30 days", () => {
    expect(bucketProps(config.bucketNames.backups).LifecycleConfiguration.Rules).toContainEqual(
      expect.objectContaining({ ExpirationInDays: 30, Status: "Enabled" }),
    );
    expect(bucketProps(config.bucketNames.backups).LifecycleConfiguration.Rules[0].Prefix).toBeUndefined();
  });

  it("lets CloudFront read the apps and media/, never tmp/", () => {
    const policies = Object.values(main.findResources("AWS::S3::BucketPolicy"));
    const reads = policies
      .flatMap((p) => p.Properties.PolicyDocument.Statement)
      .filter((s) => s.Sid === "CloudFrontRead");
    expect(reads).toHaveLength(3);
    for (const s of reads) {
      expect(s.Principal).toEqual({ Service: "cloudfront.amazonaws.com" });
      expect(s.Action).toBe("s3:GetObject");
      expect(s.Condition).toEqual({
        StringLike: { "AWS:SourceArn": "arn:aws:cloudfront::111111111111:distribution/*" },
      });
    }
    const imagesRead = JSON.stringify(reads.map((s) => s.Resource));
    expect(imagesRead).toContain("/media/*");
    expect(imagesRead).not.toContain("tmp/");
  });
});

describe("server", () => {
  it("runs one 1 GB Lightsail instance that is kept if ever replaced", () => {
    main.resourceCountIs("AWS::Lightsail::Instance", 1);
    main.hasResource("AWS::Lightsail::Instance", {
      DeletionPolicy: "Retain",
      Properties: Match.objectLike({ BundleId: SERVER_BUNDLE_ID, AvailabilityZone: `${config.region}a` }),
    });
    main.hasResource("AWS::Lightsail::StaticIp", { DeletionPolicy: "Retain" });
  });

  it("opens 443 to the world and 22 to Qusai's IPv4 only, nothing else", () => {
    const [instance] = Object.values(main.findResources("AWS::Lightsail::Instance"));
    const ports = instance.Properties.Networking.Ports;
    expect(ports).toEqual([
      { FromPort: 443, ToPort: 443, Protocol: "tcp", Cidrs: ["0.0.0.0/0"], Ipv6Cidrs: ["::/0"] },
      { FromPort: 22, ToPort: 22, Protocol: "tcp", Cidrs: ["203.0.113.10/32"] },
    ]);
  });

  it("puts the SSH public key in the first-boot script", () => {
    const [instance] = Object.values(main.findResources("AWS::Lightsail::Instance"));
    const userData: string = instance.Properties.UserData;
    expect(userData).toContain(`SSH_PUBLIC_KEY='${config.sshPublicKey}'`);
    expect(userData).not.toContain("__SSH_PUBLIC_KEY__");
    expect(userData).toContain("docker network create styler-net");
    expect(userData).toContain("docker volume create styler-db-data");
  });

  it("gives the server's IAM user exactly the images and backups permissions", () => {
    main.resourceCountIs("AWS::IAM::AccessKey", 0); // created by hand, never in a template
    const [policy] = Object.values(main.findResources("AWS::IAM::Policy"));
    const images = `arn:aws:s3:::${config.bucketNames.images}`;
    const backups = `arn:aws:s3:::${config.bucketNames.backups}`;
    expect(policy.Properties.PolicyDocument.Statement).toEqual([
      { Sid: "ImagesList", Effect: "Allow", Action: "s3:ListBucket", Resource: images },
      {
        Sid: "ImagesReadWrite",
        Effect: "Allow",
        Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        Resource: [`${images}/tmp/*`, `${images}/media/*`],
      },
      { Sid: "BackupsAdd", Effect: "Allow", Action: "s3:PutObject", Resource: `${backups}/*` },
    ]);
  });
});

describe("certificate", () => {
  it("covers both names with DNS validation", () => {
    cloudfront.hasResourceProperties("AWS::CertificateManager::Certificate", {
      DomainName: "example.com",
      SubjectAlternativeNames: ["admin.example.com"],
      ValidationMethod: "DNS",
    });
  });
});

describe("frontend", () => {
  function distribution(alias: string) {
    const found = cloudfront.findResources("AWS::CloudFront::Distribution", {
      Properties: { DistributionConfig: { Aliases: [alias] } },
    });
    const [d] = Object.values(found);
    expect(d, alias).toBeDefined();
    return d.Properties.DistributionConfig;
  }
  const apiOrigin = (dist: ReturnType<typeof distribution>) =>
    dist.Origins.find((o: { DomainName: string }) => o.DomainName === "origin.example.com");

  it("routes the storefront's /media/* and /api/*, never /api/admin/*", () => {
    const paths = distribution("example.com").CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern);
    expect(paths).toEqual(["/media/*", "/api/*"]);
  });

  it("routes the dashboard's /media/* and /api/admin/* only", () => {
    const paths = distribution("admin.example.com").CacheBehaviors.map(
      (b: { PathPattern: string }) => b.PathPattern,
    );
    expect(paths).toEqual(["/media/*", "/api/admin/*"]);
  });

  it("sends each distribution's own secret to the server, over HTTPS only", () => {
    for (const [alias, secret] of [
      ["example.com", config.storefrontOriginSecret],
      ["admin.example.com", config.adminOriginSecret],
    ]) {
      const origin = apiOrigin(distribution(alias));
      expect(origin.OriginCustomHeaders).toEqual([{ HeaderName: ORIGIN_SECRET_HEADER, HeaderValue: secret }]);
      expect(origin.CustomOriginConfig).toMatchObject({
        OriginProtocolPolicy: "https-only",
        OriginSSLProtocols: ["TLSv1.2"],
      });
    }
  });

  it("forwards CloudFront-Viewer-Address and never the viewer's Host", () => {
    const policies = Object.values(cloudfront.findResources("AWS::CloudFront::OriginRequestPolicy"));
    expect(policies).toHaveLength(2);
    for (const p of policies) {
      const headers = p.Properties.OriginRequestPolicyConfig.HeadersConfig;
      expect(headers.HeaderBehavior).toBe("whitelist");
      expect(headers.Headers).toContain("CloudFront-Viewer-Address");
      expect(headers.Headers.map((h: string) => h.toLowerCase())).not.toContain("host");
    }
  });

  it("never caches the API, and sends the session cookie on the admin API only", () => {
    const cachingDisabled = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
    const policies = cloudfront.findResources("AWS::CloudFront::OriginRequestPolicy");
    const cookiesOf = (ref: { Ref: string }) =>
      policies[ref.Ref].Properties.OriginRequestPolicyConfig.CookiesConfig.CookieBehavior;
    const api = (alias: string) =>
      distribution(alias).CacheBehaviors.find((b: { PathPattern: string }) => b.PathPattern.startsWith("/api"));
    expect(api("example.com").CachePolicyId).toBe(cachingDisabled);
    expect(api("admin.example.com").CachePolicyId).toBe(cachingDisabled);
    expect(cookiesOf(api("example.com").OriginRequestPolicyId)).toBe("none");
    expect(cookiesOf(api("admin.example.com").OriginRequestPolicyId)).toBe("all");
  });

  it("serves the app shell with a function, not error pages that would hide API errors", () => {
    for (const alias of ["example.com", "admin.example.com"]) {
      const d = distribution(alias);
      expect(d.CustomErrorResponses).toBeUndefined();
      expect(d.DefaultCacheBehavior.FunctionAssociations).toHaveLength(1);
      expect(d.ViewerCertificate).toMatchObject({ MinimumProtocolVersion: "TLSv1.2_2021" });
    }
  });

  it("marks the dashboard noindex", () => {
    cloudfront.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: Match.objectLike({
        CustomHeadersConfig: { Items: [{ Header: "X-Robots-Tag", Value: "noindex, nofollow", Override: true }] },
      }),
    });
  });
});

describe("budget", () => {
  it("alerts by email when Styler's costs pass 10 USD a month, actual and forecast", () => {
    main.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: Match.objectLike({
        BudgetLimit: { Amount: 10, Unit: "USD" },
        TimeUnit: "MONTHLY",
        // The account is shared with other projects: only Styler's tagged costs count.
        CostFilters: { TagKeyValue: ["user:project$styler"] },
      }),
      NotificationsWithSubscribers: [
        Match.objectLike({
          Notification: Match.objectLike({ NotificationType: "ACTUAL", Threshold: 100 }),
          Subscribers: [{ SubscriptionType: "EMAIL", Address: "alerts@example.com" }],
        }),
        Match.objectLike({ Notification: Match.objectLike({ NotificationType: "FORECASTED" }) }),
      ],
    });
  });
});
