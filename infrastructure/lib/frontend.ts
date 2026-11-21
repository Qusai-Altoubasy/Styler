/**
 * The two CloudFront distributions, in us-east-1 next to the certificate:
 *
 * | Distribution | `/*`              | `/media/*`    | API            |
 * |--------------|-------------------|---------------|----------------|
 * | storefront   | storefront bucket | images bucket | `/api/*`       |
 * | admin        | admin bucket      | images bucket | `/api/admin/*` |
 *
 * The API goes to the server at origin.<domain> over HTTPS. Each distribution adds
 * its own secret header; Caddy refuses a request without one, and opens /api/admin/*
 * only to the admin distribution's secret. The viewer's Host is never forwarded:
 * Caddy holds a certificate for origin.<domain> only.
 *
 * The buckets live in AWS_REGION and are referenced by name, so there are no
 * cross-region references; Styler-CloudFront only has to be deployed after Styler.
 */
import { readFileSync } from "node:fs";
import { Annotations, Duration } from "aws-cdk-lib";
import type * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { ORIGIN_SECRET_HEADER, output, type StylerConfig } from "./config.ts";

export interface FrontendProps {
  config: StylerConfig;
  certificate: acm.ICertificate;
}

/** Viewer headers the API reads, plus the customer's address filled in by CloudFront
 * (CLIENT_IP_HEADER). Host is deliberately absent. */
const API_FORWARDED_HEADERS = ["CloudFront-Viewer-Address", "Content-Type", "Accept"];

/** What differs between the two distributions; everything else is shared. */
interface Site {
  /** Prefix of the construct ids and of the stack outputs the deploy scripts read. */
  id: "Storefront" | "Admin";
  domain: string;
  appBucket: string;
  apiPath: string;
  /** The secret this distribution sends to the server (Caddy checks it). */
  originSecret: string;
  apiRequestPolicy: cloudfront.IOriginRequestPolicy;
  responseHeadersPolicy: cloudfront.IResponseHeadersPolicy;
}

/** The pieces both distributions use. */
interface Shared {
  certificate: acm.ICertificate;
  imagesOrigin: cloudfront.IOrigin;
  spaRewrite: cloudfront.IFunction;
}

export class Frontend extends Construct {
  private readonly config: StylerConfig;

  constructor(scope: Construct, id: string, props: FrontendProps) {
    super(scope, id);
    this.config = props.config;
    Annotations.of(this).acknowledgeWarning(
      "@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac",
      "The Styler stack writes the CloudFront read policy on every bucket",
    );

    const shared: Shared = {
      certificate: props.certificate,
      imagesOrigin: this.s3Origin("ImagesBucket", this.config.bucketNames.images),
      spaRewrite: new cloudfront.Function(this, "SpaRewrite", {
        functionName: "styler-spa-rewrite",
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        code: cloudfront.FunctionCode.fromInline(
          readFileSync(new URL("./spa-rewrite.js", import.meta.url), "utf8"),
        ),
        comment: "Serve index.html for app routes",
      }),
    };

    this.addDistribution(shared, {
      id: "Storefront",
      domain: this.config.domain,
      appBucket: this.config.bucketNames.storefront,
      apiPath: "/api/*",
      originSecret: this.config.storefrontOriginSecret,
      // The storefront API needs no cookies.
      apiRequestPolicy: this.apiRequestPolicy("PublicApiRequests", "styler-public-api",
        cloudfront.OriginRequestCookieBehavior.none()),
      responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS,
    });
    this.addDistribution(shared, {
      id: "Admin",
      domain: this.config.adminDomain,
      appBucket: this.config.bucketNames.admin,
      apiPath: "/api/admin/*",
      originSecret: this.config.adminOriginSecret,
      // The dashboard API needs the session cookie.
      apiRequestPolicy: this.apiRequestPolicy("AdminApiRequests", "styler-admin-api",
        cloudfront.OriginRequestCookieBehavior.all()),
      responseHeadersPolicy: this.adminResponseHeaders(),
    });
  }

  private addDistribution(shared: Shared, site: Site): void {
    const common = {
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      responseHeadersPolicy: site.responseHeadersPolicy,
    };
    const distribution = new cloudfront.Distribution(this, `${site.id}Distribution`, {
      comment: `Styler ${site.id.toLowerCase()}`,
      domainNames: [site.domain],
      certificate: shared.certificate,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      // Includes the Middle East edges, close to customers in Jordan.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      defaultRootObject: "index.html",
      defaultBehavior: {
        ...common,
        origin: this.s3Origin(`${site.id}AppBucket`, site.appBucket),
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
        functionAssociations: [
          { function: shared.spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors: {
        "/media/*": {
          ...common,
          origin: shared.imagesOrigin,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
        [site.apiPath]: {
          ...common,
          origin: this.apiOrigin(site.originSecret),
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: site.apiRequestPolicy,
        },
      },
    });

    output(this, `${site.id}DistributionId`, distribution.distributionId);
    // Cloudflare: a DNS-only CNAME from the site's name to this.
    output(this, `${site.id}DistributionDomainName`, distribution.distributionDomainName);
  }

  /** A bucket of the Styler stack, read through Origin Access Control. Its policy is
   * written there (any distribution of this account), so the origin does not try. */
  private s3Origin(constructId: string, bucketName: string): cloudfront.IOrigin {
    const bucket = s3.Bucket.fromBucketAttributes(this, constructId, {
      bucketName,
      region: this.config.region,
    });
    return origins.S3BucketOrigin.withOriginAccessControl(bucket, {
      originAccessLevels: [cloudfront.AccessLevel.READ],
    });
  }

  /** The server, over HTTPS, with this distribution's secret header. */
  private apiOrigin(originSecret: string): cloudfront.IOrigin {
    return new origins.HttpOrigin(this.config.originDomain, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      customHeaders: { [ORIGIN_SECRET_HEADER]: originSecret },
      readTimeout: Duration.seconds(30),
    });
  }

  /** What CloudFront passes to the API: the allow-listed headers and all query strings. */
  private apiRequestPolicy(
    constructId: string,
    name: string,
    cookies: cloudfront.OriginRequestCookieBehavior,
  ): cloudfront.IOriginRequestPolicy {
    return new cloudfront.OriginRequestPolicy(this, constructId, {
      originRequestPolicyName: name,
      headerBehavior: cloudfront.OriginRequestHeaderBehavior.allowList(...API_FORWARDED_HEADERS),
      cookieBehavior: cookies,
      queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
    });
  }

  /** Security headers, and keep the dashboard out of search engines. */
  private adminResponseHeaders(): cloudfront.IResponseHeadersPolicy {
    return new cloudfront.ResponseHeadersPolicy(this, "AdminResponseHeaders", {
      responseHeadersPolicyName: "styler-admin-headers",
      comment: "Security headers, and keep the dashboard out of search engines",
      securityHeadersBehavior: {
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        strictTransportSecurity: { accessControlMaxAge: Duration.days(365), override: true },
      },
      customHeadersBehavior: {
        customHeaders: [{ header: "X-Robots-Tag", value: "noindex, nofollow", override: true }],
      },
    });
  }
}
