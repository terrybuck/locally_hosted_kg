import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCliBundle, resolveDefaultCliBundlePath } from "./cli-bundle.js";

describe("cli-bundle loader", () => {
  const originalEnv = process.env.KG_CLI_BUNDLE_PATH;
  const dirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-bundle-test-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.KG_CLI_BUNDLE_PATH;
    else process.env.KG_CLI_BUNDLE_PATH = originalEnv;
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("loads bundle bytes, sha256, size, and sibling package.json version", () => {
    const root = makeTempDir();
    const dist = path.join(root, "dist");
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: "1.2.3" }));
    const content = "#!/usr/bin/env node\nconsole.log('ok');\n";
    const bundlePath = path.join(dist, "kg.mjs");
    fs.writeFileSync(bundlePath, content, "utf8");

    const loaded = loadCliBundle(bundlePath);
    expect(loaded).toBeDefined();
    expect(loaded?.version).toBe("1.2.3");
    expect(loaded?.filename).toBe("kg.mjs");
    expect(loaded?.size).toBe(Buffer.byteLength(content));
    expect(loaded?.sha256).toBe(crypto.createHash("sha256").update(content).digest("hex"));
    expect(loaded?.bytes.toString("utf8")).toBe(content);
  });

  it("falls back to version 0.0.0 when package.json is missing or lacks string version", () => {
    const root = makeTempDir();
    const dist = path.join(root, "dist");
    fs.mkdirSync(dist, { recursive: true });
    const bundlePath = path.join(dist, "kg.mjs");
    fs.writeFileSync(bundlePath, "#!/usr/bin/env node\n", "utf8");

    expect(loadCliBundle(bundlePath)?.version).toBe("0.0.0");

    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: 123 }));
    expect(loadCliBundle(bundlePath)?.version).toBe("0.0.0");
  });

  it("returns undefined when bundle path does not exist", () => {
    const root = makeTempDir();
    expect(loadCliBundle(path.join(root, "missing.mjs"))).toBeUndefined();
  });

  it("respects KG_CLI_BUNDLE_PATH env override and falls back to workspace path", () => {
    delete process.env.KG_CLI_BUNDLE_PATH;
    expect(resolveDefaultCliBundlePath().replace(/\\/g, "/")).toMatch(/packages\/kg-cli\/dist\/kg\.mjs$/);

    process.env.KG_CLI_BUNDLE_PATH = "/tmp/custom-kg.mjs";
    expect(resolveDefaultCliBundlePath()).toBe(path.resolve("/tmp/custom-kg.mjs"));
  });
});
