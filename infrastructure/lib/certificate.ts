/**
 * One ACM certificate for both names (the storefront domain and admin.<domain>), in
 * us-east-1 because CloudFront only uses certificates from there. Free.
 *
 * DNS is on Cloudflare, outside CDK, so validation is manual: while `cdk deploy` waits
 * on the Styler-CloudFront stack, add the CNAME records ACM asks for in Cloudflare
 * (DNS only). The steps are in infrastructure/README.md.
 */
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import { Construct } from "constructs";
import { output, type StylerConfig } from "./config.ts";

export interface CertificateProps {
  config: StylerConfig;
}

export class Certificate extends Construct {
  readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: CertificateProps) {
    super(scope, id);
    const { config } = props;

    this.certificate = new acm.Certificate(this, "Certificate", {
      domainName: config.domain,
      subjectAlternativeNames: [config.adminDomain],
      validation: acm.CertificateValidation.fromDns(),
    });

    output(this, "CertificateArn", this.certificate.certificateArn);
  }
}
