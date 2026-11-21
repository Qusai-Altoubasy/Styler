/**
 * The four buckets, all in AWS_REGION, all private:
 * - storefront and admin: the two built React apps, read only by CloudFront.
 * - images: `tmp/` for fresh uploads (deleted after a day), `media/` for saved images,
 *   which CloudFront serves under `/media/*`. Uploads come from the admin domain only.
 * - backups: the nightly and pre-deploy `pg_dump` files, deleted after 30 days.
 *
 * CloudFront reads through Origin Access Control. The bucket policies allow any
 * distribution of this account (not one by id), so the buckets never depend on the
 * distributions, which live in another region.
 */
import { Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import { output, type StylerConfig } from "./config.ts";

export interface StorageProps {
  config: StylerConfig;
}

export class Storage extends Construct {
  constructor(scope: Construct, id: string, props: StorageProps) {
    super(scope, id);
    const { config } = props;
    const names = config.bucketNames;

    const privateBucket = (constructId: string, bucketName: string, extra: Partial<s3.BucketProps> = {}) =>
      new s3.Bucket(this, constructId, {
        bucketName,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        encryption: s3.BucketEncryption.S3_MANAGED,
        enforceSSL: true,
        objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
        // Deleting the stack never deletes images, backups or the apps.
        removalPolicy: RemovalPolicy.RETAIN,
        ...extra,
      });

    const storefront = privateBucket("StorefrontBucket", names.storefront);
    const admin = privateBucket("AdminBucket", names.admin);

    const images = privateBucket("ImagesBucket", names.images, {
      lifecycleRules: [
        { id: "delete-unsaved-uploads", prefix: "tmp/", expiration: Duration.days(1) },
        { id: "abort-incomplete-uploads", abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      // The manager's browser posts the presigned form straight to S3.
      cors: [
        {
          allowedOrigins: [`https://${config.adminDomain}`],
          allowedMethods: [s3.HttpMethods.POST],
          allowedHeaders: ["*"],
          maxAge: 3000,
        },
      ],
    });

    const backups = privateBucket("BackupsBucket", names.backups, {
      lifecycleRules: [
        { id: "delete-old-backups", expiration: Duration.days(30) },
        { id: "abort-incomplete-uploads", abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    });

    // Origin Access Control: CloudFront signs its requests; only this account's
    // distributions may read, and only the paths they serve.
    const cloudFrontRead = (bucket: s3.Bucket, path: string) =>
      bucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: "CloudFrontRead",
          principals: [new iam.ServicePrincipal("cloudfront.amazonaws.com")],
          actions: ["s3:GetObject"],
          resources: [bucket.arnForObjects(path)],
          conditions: {
            StringLike: { "AWS:SourceArn": `arn:aws:cloudfront::${Stack.of(this).account}:distribution/*` },
          },
        }),
      );
    cloudFrontRead(storefront, "*");
    cloudFrontRead(admin, "*");
    cloudFrontRead(images, "media/*"); // never tmp/: unsaved uploads stay private

    output(this, "StorefrontBucketName", storefront.bucketName);
    output(this, "AdminBucketName", admin.bucketName);
    output(this, "ImagesBucketName", images.bucketName);
    output(this, "BackupsBucketName", backups.bucketName);
  }
}
