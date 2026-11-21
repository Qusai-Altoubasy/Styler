import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, parseEnvFile } from "../lib/config.ts";

const FIXTURES = resolve(import.meta.dirname, "fixtures");
const placeholder = readFileSync(join(FIXTURES, "placeholder.env"), "utf8");

/** Writes a copy of the placeholder file with some lines changed, next to its key. */
function withChanges(changes: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "styler-config-"));
  const lines = placeholder.split("\n").map((line) => {
    const key = line.split("=")[0];
    return key in changes ? `${key}=${changes[key]}` : line;
  });
  const path = join(dir, "test.env");
  writeFileSync(path, lines.join("\n").replace("./placeholder_key", join(FIXTURES, "placeholder_key")));
  return path;
}

describe("parseEnvFile", () => {
  it("reads KEY=VALUE lines, skips comments and strips quotes", () => {
    expect(parseEnvFile("# c\n\nA=1\nB='two words'\nC=\"x\"\nD=\nE=a=b\n")).toEqual({
      A: "1",
      B: "two words",
      C: "x",
      D: "",
      E: "a=b",
    });
  });
});

describe("loadConfig", () => {
  it("derives the admin and origin names and the bucket names", () => {
    const config = loadConfig(join(FIXTURES, "placeholder.env"));
    expect(config.adminDomain).toBe("admin.example.com");
    expect(config.originDomain).toBe("origin.example.com");
    expect(config.adminCidr).toBe("203.0.113.10/32");
    expect(config.bucketNames.images).toBe("styler-111111111111-images");
    expect(config.sshPublicKey).toMatch(/^ssh-ed25519 /);
  });

  it("names every empty setting at once", () => {
    const path = withChanges({ AWS_ACCOUNT_ID: "", DOMAIN: "", ADMIN_ORIGIN_SECRET: "" });
    expect(() => loadConfig(path)).toThrow(/AWS_ACCOUNT_ID: empty[\s\S]*DOMAIN: empty[\s\S]*ADMIN_ORIGIN_SECRET: empty/);
  });

  it.each([
    ["AWS_ACCOUNT_ID", "12345"],
    ["DOMAIN", "Styler.JO"],
    ["DOMAIN", "https://styler.jo"],
    ["ADMIN_IP", "203.0.113.10/24"],
    ["ADMIN_IP", "0.0.0.0/0"],
    ["ALERT_EMAIL", "nobody"],
    ["STOREFRONT_ORIGIN_SECRET", "short"],
  ])("refuses %s=%s", (key, value) => {
    expect(() => loadConfig(withChanges({ [key]: value }))).toThrow(new RegExp(`${key}: invalid`));
  });

  it("refuses the same secret for both distributions", () => {
    const same = "3".repeat(64);
    const path = withChanges({ STOREFRONT_ORIGIN_SECRET: same, ADMIN_ORIGIN_SECRET: same });
    expect(() => loadConfig(path)).toThrow(/must differ/);
  });

  it("refuses a missing public key", () => {
    expect(() => loadConfig(withChanges({ SSH_KEY_PATH: "/nonexistent/key" }))).toThrow(/key.pub not found/);
  });

  it("explains how to create a missing file", () => {
    expect(() => loadConfig("/nonexistent/.env.prod")).toThrow(/init-prod-env\.sh/);
  });
});
