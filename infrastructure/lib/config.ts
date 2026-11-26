/**
 * Reads the production settings from the one file Qusai fills in: `deploy/.env.prod`
 * (copied from the committed `deploy/.env.prod.example`). Nothing here has a default:
 * a missing or malformed value stops `cdk synth` with a message naming the setting.
 *
 * The same file feeds the deploy scripts and the server's compose file, so every
 * account-, domain- or person-specific value lives in exactly one place.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { CfnOutput } from "aws-cdk-lib";
import type { Construct } from "constructs";

/** The two stacks. The deploy scripts (deploy/scripts/lib/common.sh) read their outputs by
 * these names:
 * - `Styler` in AWS_REGION: the buckets, the server and the budget.
 * - `Styler-CloudFront` in us-east-1: the certificate and the two distributions. */
export const STACK_NAMES = {
  main: "Styler",
  cloudfront: "Styler-CloudFront",
} as const;

/** CloudFront only takes certificates from us-east-1, so the certificate and the
 * distributions live there. Everything else (server, buckets) is in AWS_REGION. */
export const CLOUDFRONT_REGION = "us-east-1";

/** Every resource that takes tags gets this one, so Styler's resources stand apart from
 * other projects in the same account: in the console, in Tag Editor, and on the bill
 * (once `project` is activated as a cost allocation tag). */
export const PROJECT_TAG = { key: "project", value: "styler" } as const;

/** The header CloudFront adds on every request to the server; Caddy checks it. */
export const ORIGIN_SECRET_HEADER = "X-Origin-Secret";

export interface StylerConfig {
  account: string;
  region: string;
  /** The storefront's domain, e.g. `styler.jo`. */
  domain: string;
  /** The dashboard's domain: always `admin.<domain>`. */
  adminDomain: string;
  /** The server's own name, used only by CloudFront and SSH: `origin.<domain>`. */
  originDomain: string;
  /** Qusai's public IPv4, the only address allowed on SSH, as a /32. */
  adminCidr: string;
  /** The public half of the SSH key the server accepts. */
  sshPublicKey: string;
  alertEmail: string;
  storefrontOriginSecret: string;
  adminOriginSecret: string;
  bucketNames: { storefront: string; admin: string; images: string; backups: string };
}

/** Parses an env file (KEY=VALUE lines, `#` comments) the way compose reads it. */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) throw new Error(`Not a KEY=VALUE line: ${line.slice(0, 40)}`);
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && /^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    values[line.slice(0, eq).trim()] = value;
  }
  return values;
}

const HOSTNAME = /^(?=.{4,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IPV4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SSH_PUBLIC_KEY = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]+=*( [^'\n]*)?$/;
/** `openssl rand -hex 32`, as written by deploy/scripts/init-prod-env.sh. */
const ORIGIN_SECRET = /^[0-9a-f]{64}$/;

function expandPath(path: string, base: string): string {
  if (path === "~" || path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return isAbsolute(path) ? path : resolve(base, path);
}

/** Loads and checks the config. `envFile` defaults to `STYLER_ENV_FILE`, then
 * `deploy/.env.prod` next to this repository's `infrastructure/` folder. */
export function loadConfig(envFile?: string): StylerConfig {
  const path = resolve(
    envFile ?? process.env.STYLER_ENV_FILE ?? resolve(import.meta.dirname, "../../deploy/.env.prod"),
  );
  if (!existsSync(path)) {
    throw new Error(`${path} not found: run deploy/scripts/init-prod-env.sh, then fill it in`);
  }
  const env = parseEnvFile(readFileSync(path, "utf8"));
  const problems: string[] = [];

  function need(name: string, pattern: RegExp, hint: string): string {
    const value = env[name] ?? "";
    if (!pattern.test(value)) problems.push(`${name}: ${value ? "invalid" : "empty"} (${hint})`);
    return value;
  }

  const account = need("AWS_ACCOUNT_ID", /^\d{12}$/, "the 12-digit account id");
  const region = need("AWS_REGION", /^[a-z]{2}-[a-z]+-\d$/, "eu-west-1");
  const domain = need("DOMAIN", HOSTNAME, "lowercase, e.g. styler.jo");
  const adminIp = need("ADMIN_IP", IPV4, "your public IPv4, e.g. 203.0.113.10");
  const alertEmail = need("ALERT_EMAIL", EMAIL, "where the budget alert goes");
  const storefrontOriginSecret = need("STOREFRONT_ORIGIN_SECRET", ORIGIN_SECRET, "run deploy/scripts/init-prod-env.sh");
  const adminOriginSecret = need("ADMIN_ORIGIN_SECRET", ORIGIN_SECRET, "run deploy/scripts/init-prod-env.sh");
  if (storefrontOriginSecret && storefrontOriginSecret === adminOriginSecret) {
    problems.push("STOREFRONT_ORIGIN_SECRET and ADMIN_ORIGIN_SECRET must differ");
  }

  let sshPublicKey = "";
  const keyPath = env.SSH_KEY_PATH ?? "";
  if (!keyPath) {
    problems.push("SSH_KEY_PATH: empty (the private key; its .pub must sit next to it)");
  } else {
    const pubPath = `${expandPath(keyPath, dirname(path))}.pub`;
    if (!existsSync(pubPath)) {
      problems.push(`SSH_KEY_PATH: ${pubPath} not found`);
    } else {
      sshPublicKey = readFileSync(pubPath, "utf8").trim();
      if (!SSH_PUBLIC_KEY.test(sshPublicKey)) problems.push(`SSH_KEY_PATH: ${pubPath} is not an SSH public key`);
    }
  }

  if (problems.length) throw new Error(`Problems in ${path}:\n  - ${problems.join("\n  - ")}`);

  const bucket = (purpose: string) => `styler-${account}-${purpose}`;
  return {
    account,
    region,
    domain,
    adminDomain: `admin.${domain}`,
    originDomain: `origin.${domain}`,
    adminCidr: `${adminIp}/32`,
    sshPublicKey,
    alertEmail,
    storefrontOriginSecret,
    adminOriginSecret,
    bucketNames: {
      storefront: bucket("storefront"),
      admin: bucket("admin"),
      images: bucket("images"),
      backups: bucket("backups"),
    },
  };
}

/** A stack output whose key is exactly `key` (not prefixed with the construct's path),
 * so the deploy scripts can read it by that name. */
export function output(scope: Construct, key: string, value: string): CfnOutput {
  const out = new CfnOutput(scope, key, { value });
  out.overrideLogicalId(key);
  return out;
}
