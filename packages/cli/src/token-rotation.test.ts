import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  generateToken,
  parseDotEnv,
  rotateTokensFile,
  rotateTokensInEnvContent,
  upsertDotEnv,
} from "./token-rotation.js";

describe("token-rotation", () => {
  it("generates 64-character hex tokens by default", () => {
    const t1 = generateToken();
    const t2 = generateToken();
    expect(t1).toMatch(/^[0-9a-f]{64}$/);
    expect(t2).toMatch(/^[0-9a-f]{64}$/);
    expect(t1).not.toBe(t2);
  });

  it("parses and upserts .env while preserving comments and unrelated keys", () => {
    const initial = [
      "# Header comment",
      "DEFAULT_GRAPH=repo_graphs",
      'KG_API_TOKEN="old-secret"',
      "CLOUDFLARE_TUNNEL_TOKEN=cf-tok",
      "",
    ].join("\n");

    const parsed = parseDotEnv(initial);
    expect(parsed.get("KG_API_TOKEN")).toBe("old-secret");
    expect(parsed.get("DEFAULT_GRAPH")).toBe("repo_graphs");

    const updated = upsertDotEnv(initial, {
      KG_API_TOKEN: "new-secret",
      KG_API_TOKEN_PREVIOUS: "old-secret",
    });

    expect(updated).toContain("# Header comment");
    expect(updated).toContain("DEFAULT_GRAPH=repo_graphs");
    expect(updated).toContain("CLOUDFLARE_TUNNEL_TOKEN=cf-tok");
    expect(updated).toContain("KG_API_TOKEN=new-secret");
    expect(updated).toContain("KG_API_TOKEN_PREVIOUS=old-secret");
  });

  it("rotates API token with 24h grace period by default", () => {
    const now = Date.parse("2027-01-01T12:00:00.000Z");
    const result = rotateTokensInEnvContent("KG_API_TOKEN=old-api\n", {
      target: "api",
      nowMs: now,
      generate: () => "new-api-hex",
    });

    expect(result.rotated.api).toEqual({
      token: "new-api-hex",
      previousKept: true,
      previousExpiresAt: "2027-01-02T12:00:00.000Z",
    });
    expect(result.rotated.admin).toBeUndefined();

    const parsed = parseDotEnv(result.updatedContent);
    expect(parsed.get("KG_API_TOKEN")).toBe("new-api-hex");
    expect(parsed.get("KG_API_TOKEN_PREVIOUS")).toBe("old-api");
    expect(parsed.get("KG_API_TOKEN_PREVIOUS_EXPIRES_AT")).toBe("2027-01-02T12:00:00.000Z");
  });

  it("rotates both API and admin tokens and supports zero-grace immediate revocation", () => {
    let seq = 0;
    const result = rotateTokensInEnvContent("KG_API_TOKEN=old-api\nKG_ADMIN_TOKEN=old-admin\n", {
      target: "both",
      graceHours: 0,
      generate: () => `tok-${++seq}`,
    });

    expect(result.rotated.api).toEqual({
      token: "tok-1",
      previousKept: false,
      previousExpiresAt: null,
    });
    expect(result.rotated.admin).toEqual({
      token: "tok-2",
      previousKept: false,
      previousExpiresAt: null,
    });

    const parsed = parseDotEnv(result.updatedContent);
    expect(parsed.get("KG_API_TOKEN")).toBe("tok-1");
    expect(parsed.get("KG_API_TOKEN_PREVIOUS")).toBe("");
    expect(parsed.get("KG_ADMIN_TOKEN")).toBe("tok-2");
    expect(parsed.get("KG_ADMIN_TOKEN_PREVIOUS")).toBe("");
  });

  it("revokes previous tokens without rotating active tokens when revokePreviousOnly is true", () => {
    const initial = [
      "KG_API_TOKEN=active-api",
      "KG_API_TOKEN_PREVIOUS=old-api",
      "KG_API_TOKEN_PREVIOUS_EXPIRES_AT=2027-01-02T00:00:00.000Z",
      "KG_ADMIN_TOKEN=active-admin",
      "KG_ADMIN_TOKEN_PREVIOUS=old-admin",
      "KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT=2027-01-02T00:00:00.000Z",
    ].join("\n");

    const result = rotateTokensInEnvContent(initial, {
      target: "both",
      revokePreviousOnly: true,
    });

    expect(result.rotated).toEqual({});
    expect(result.revokedPrevious).toEqual(["KG_API_TOKEN_PREVIOUS", "KG_ADMIN_TOKEN_PREVIOUS"]);
    const parsed = parseDotEnv(result.updatedContent);
    expect(parsed.get("KG_API_TOKEN")).toBe("active-api");
    expect(parsed.get("KG_API_TOKEN_PREVIOUS")).toBe("");
    expect(parsed.get("KG_ADMIN_TOKEN")).toBe("active-admin");
    expect(parsed.get("KG_ADMIN_TOKEN_PREVIOUS")).toBe("");
  });

  it("rejects negative grace hours and honors dryRun on disk", () => {
    expect(() => rotateTokensInEnvContent("", { graceHours: -1 })).toThrow(/non-negative/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-rotate-"));
    const envPath = path.join(tmpDir, ".env");
    fs.writeFileSync(envPath, "KG_API_TOKEN=orig\n", "utf8");

    try {
      const dry = rotateTokensFile(envPath, { dryRun: true, generate: () => "next-tok" });
      expect(dry.dryRun).toBe(true);
      expect(fs.readFileSync(envPath, "utf8")).toBe("KG_API_TOKEN=orig\n");

      const live = rotateTokensFile(envPath, { dryRun: false, generate: () => "next-tok" });
      expect(live.dryRun).toBe(false);
      expect(parseDotEnv(fs.readFileSync(envPath, "utf8")).get("KG_API_TOKEN")).toBe("next-tok");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
