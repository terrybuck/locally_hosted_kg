import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgv } from "./args.js";
import type { CliIo } from "./types.js";
import {
  atomicWriteExecutable,
  getUpdateCachePath,
  isDevCheckoutPath,
  isUpdateCacheFresh,
  maybeAutoUpdate,
  readLocalScriptSha,
  runSelfUpdate,
  sha256Hex,
  validateBundleBytes,
  writeUpdateCache,
} from "./updater.js";

describe("kg-cli self-updater", () => {
  const dirs: string[] = [];

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-updater-test-"));
    dirs.push(dir);
    return dir;
  }

  function makeIo(overrides: Partial<CliIo> = {}): CliIo {
    return {
      stdout: () => {},
      stderr: () => {},
      readStdin: async () => "",
      isTty: false,
      cwd: os.tmpdir(),
      env: {},
      scriptPath: "/tmp/nonexistent-kg",
      execSelf: () => 0,
      runExternal: () => ({ status: 1, stdout: "", stderr: "not mocked" }),
      now: () => 1_000_000,
      fetchImpl: fetch,
      ...overrides,
    };
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("validates shebang, SHA-256 integrity, dev checkout detection, and cache TTL", () => {
    const validBytes = Buffer.from("#!/usr/bin/env node\nconsole.log('v2');\n", "utf8");
    const sha = sha256Hex(validBytes);
    expect(validateBundleBytes(validBytes, sha)).toBe(sha);
    expect(() => validateBundleBytes(Buffer.from("console.log('no shebang')"))).toThrow(/shebang/);
    expect(() => validateBundleBytes(validBytes, "000000000000abcd")).toThrow(
      `SHA-256 mismatch: expected 000000000000, got ${sha.slice(0, 12)}`,
    );

    expect(isDevCheckoutPath("/repo/packages/kg-cli/dist/kg.mjs")).toBe(true);
    expect(isDevCheckoutPath("C:\\repo\\packages\\kg-cli\\dist\\index.js")).toBe(true);
    expect(isDevCheckoutPath("/repo/packages/kg-cli/src/index.ts")).toBe(true);
    expect(isDevCheckoutPath("/home/user/.local/bin/kg")).toBe(false);

    expect(getUpdateCachePath({}).replace(/\\/g, "/")).toContain("repo-graphs-kg-cli/update-check.json");
    const cacheDir = makeTempDir();
    const cachePath = getUpdateCachePath({ KG_CACHE_DIR: cacheDir });
    expect(isUpdateCacheFresh(cachePath, 1000, 60_000, "http://127.0.0.1:8787")).toBe(false);
    writeUpdateCache(cachePath, 1000, "http://127.0.0.1:8787");
    expect(isUpdateCacheFresh(cachePath, 30_000, 60_000, "http://127.0.0.1:8787")).toBe(true);
    expect(isUpdateCacheFresh(cachePath, 61_000, 60_000, "http://127.0.0.1:8787")).toBe(false);
    expect(isUpdateCacheFresh(cachePath, 30_000, 60_000, "http://127.0.0.1:9999")).toBe(false);
  });

  it("atomically writes executable scripts and cleans up temp file on rename failure", () => {
    const dir = makeTempDir();
    const target = path.join(dir, "kg.mjs");
    const bytes = Buffer.from("#!/usr/bin/env node\n// v1\n", "utf8");
    atomicWriteExecutable(target, bytes);
    expect(fs.readFileSync(target, "utf8")).toBe(bytes.toString("utf8"));
    expect(readLocalScriptSha(target)).toBe(sha256Hex(bytes));
    expect(readLocalScriptSha(path.join(dir, "missing"))).toBeUndefined();

    const dirAsTarget = path.join(dir, "subdir");
    fs.mkdirSync(dirAsTarget);
    expect(() => atomicWriteExecutable(dirAsTarget, bytes)).toThrow();
    const leftovers = fs.readdirSync(dir).filter((f) => f.includes(".tmp."));
    expect(leftovers).toEqual([]);
  });

  it("auto-updates installed CLI from server, swaps atomically, and re-execs once", async () => {
    const dir = makeTempDir();
    const scriptPath = path.join(dir, "kg");
    const v1 = Buffer.from("#!/usr/bin/env node\n// v1\n", "utf8");
    const v2 = Buffer.from("#!/usr/bin/env node\n// v2\n", "utf8");
    const v2Sha = sha256Hex(v2);
    fs.writeFileSync(scriptPath, v1);

    const stderrChunks: string[] = [];
    let reexecArgs: string[] = [];
    let reexecEnv: Record<string, string> = {};
    let fetchCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      fetchCalls++;
      const url = String(input);
      if (url.endsWith("/cli/version")) {
        return new Response(JSON.stringify({ version: "0.2.0", sha256: v2Sha }), { status: 200 });
      }
      if (url.endsWith("/cli/kg.mjs")) {
        return new Response(v2, {
          status: 200,
          headers: { "x-kg-cli-sha256": v2Sha, "x-kg-cli-version": "0.2.0" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const io = makeIo({
      scriptPath,
      env: { KG_CACHE_DIR: dir },
      stderr: (s) => stderrChunks.push(s),
      fetchImpl: mockFetch,
      execSelf: (args, extraEnv) => {
        reexecArgs = args;
        reexecEnv = extraEnv;
        return 42;
      },
    });

    const parsed = parseArgv(["frontier"], io.env, false);

    // Independently verify every skip guard BEFORE cache is populated
    const freshCacheDir = makeTempDir();
    const skipIo = (overrides: Partial<CliIo> = {}) =>
      makeIo({ scriptPath, env: { KG_CACHE_DIR: freshCacheDir }, fetchImpl: mockFetch, ...overrides });

    expect(await maybeAutoUpdate(skipIo({ env: { KG_CACHE_DIR: freshCacheDir, KG_UPDATED_REEXEC: "1" } }), parsed, ["frontier"])).toBeUndefined();
    expect(await maybeAutoUpdate(skipIo(), parseArgv(["--no-update", "frontier"], {}, false), [])).toBeUndefined();
    expect(await maybeAutoUpdate(skipIo(), parseArgv(["--help"], {}, false), [])).toBeUndefined();
    expect(await maybeAutoUpdate(skipIo(), parseArgv(["--version"], {}, false), [])).toBeUndefined();
    expect(await maybeAutoUpdate(skipIo(), parseArgv(["help"], {}, false), [])).toBeUndefined();
    expect(await maybeAutoUpdate(skipIo(), parseArgv([], {}, false), [])).toBeUndefined();
    expect(await maybeAutoUpdate(skipIo({ scriptPath: "/repo/packages/kg-cli/dist/kg.mjs" }), parsed, ["frontier"])).toBeUndefined();
    expect(fetchCalls).toBe(0);

    // Actual auto-update triggers fetch, atomic swap, stderr notice, and re-exec
    const exitCode = await maybeAutoUpdate(io, parsed, ["frontier"]);
    expect(exitCode).toBe(42);
    expect(fs.readFileSync(scriptPath, "utf8")).toBe(v2.toString("utf8"));
    expect(reexecArgs).toEqual(["frontier"]);
    expect(reexecEnv).toEqual({ KG_UPDATED_REEXEC: "1" });
    expect(stderrChunks.join("")).toBe(`[kg] Updated CLI to v0.2.0 (${v2Sha.slice(0, 8)}) from http://127.0.0.1:8787\n`);
    expect(fetchCalls).toBe(2);

    // Fresh cache prevents redundant network check
    expect(await maybeAutoUpdate(io, parsed, ["frontier"])).toBeUndefined();
    expect(fetchCalls).toBe(2);
  });

  it("handles unreachable server gracefully during auto-update", async () => {
    const dir = makeTempDir();
    const scriptPath = path.join(dir, "kg");
    fs.writeFileSync(scriptPath, "#!/usr/bin/env node\n// v1\n");
    const io = makeIo({
      scriptPath,
      env: { KG_CACHE_DIR: dir },
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const parsed = parseArgv(["frontier"], io.env, false);
    expect(await maybeAutoUpdate(io, parsed, ["frontier"])).toBeUndefined();
  });

  it("supports explicit runSelfUpdate for --check, server, github, auto fallback, and dev protection", async () => {
    const dir = makeTempDir();
    const scriptPath = path.join(dir, "kg");
    const v1 = Buffer.from("#!/usr/bin/env node\n// v1\n", "utf8");
    const v2 = Buffer.from("#!/usr/bin/env node\n// v2\n", "utf8");
    const v1Sha = sha256Hex(v1);
    const v2Sha = sha256Hex(v2);
    fs.writeFileSync(scriptPath, v1);

    let downloadHits = 0;
    const serverFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/cli/version")) {
        return new Response(JSON.stringify({ version: "0.2.0", sha256: v2Sha }), { status: 200 });
      }
      downloadHits++;
      return new Response(v2, { status: 200 });
    };

    const io = makeIo({ scriptPath, env: { KG_CACHE_DIR: dir }, fetchImpl: serverFetch });

    // --check via default auto source hits server version only (never downloads)
    const checkRes = await runSelfUpdate(io, parseArgv(["update", "--check"], {}, false));
    expect(checkRes).toEqual({
      status: "update_available",
      source: "server",
      current_version: "0.1.0",
      current_sha256: v1Sha,
      target_version: "0.2.0",
      target_sha256: v2Sha,
      path: scriptPath,
    });
    expect(downloadHits).toBe(0);

    // Actual update from server writes file and refreshes cache
    const updRes = await runSelfUpdate(io, parseArgv(["update", "--source", "server"], {}, false));
    expect(updRes.status).toBe("updated");
    expect(updRes.target_sha256).toBe(v2Sha);
    expect(fs.readFileSync(scriptPath, "utf8")).toBe(v2.toString("utf8"));
    expect(isUpdateCacheFresh(getUpdateCachePath(io.env), io.now(), 60_000, "http://127.0.0.1:8787")).toBe(true);

    // Running again reports up_to_date
    const sameRes = await runSelfUpdate(io, parseArgv(["update", "--source", "server"], {}, false));
    expect(sameRes.status).toBe("up_to_date");

    // Dev checkout refuses without --force with UPDATE_ERROR and hint
    const devScript = path.join(dir, "packages", "kg-cli", "dist", "kg.mjs");
    fs.mkdirSync(path.dirname(devScript), { recursive: true });
    fs.writeFileSync(devScript, v1);
    const devIo = makeIo({ scriptPath: devScript, env: { KG_CACHE_DIR: dir }, fetchImpl: serverFetch });
    await expect(
      runSelfUpdate(devIo, parseArgv(["update", "--source", "server"], {}, false)),
    ).rejects.toMatchObject({
      code: "UPDATE_ERROR",
      hint: expect.stringContaining("--force"),
    });

    const forced = await runSelfUpdate(
      devIo,
      parseArgv(["update", "--source", "server", "--force"], {}, false),
    );
    expect(forced.status).toBe("updated");

    // --source server when server returns 404 throws UPDATE_ERROR
    const noEndpointIo = makeIo({
      scriptPath,
      fetchImpl: async () => new Response("nope", { status: 404 }),
    });
    await expect(
      runSelfUpdate(noEndpointIo, parseArgv(["update", "--source", "server"], {}, false)),
    ).rejects.toMatchObject({ code: "UPDATE_ERROR", message: expect.stringContaining("/cli/version") });

    // --source auto falls back to GitHub gh with default repo and explicit repo
    const v3 = Buffer.from("#!/usr/bin/env node\n// v3-gh\n", "utf8");
    const ghCalls: Array<{ cmd: string; args: string[] }> = [];
    const ghIo = makeIo({
      scriptPath,
      env: { KG_CACHE_DIR: dir },
      fetchImpl: async () => {
        throw new Error("offline");
      },
      runExternal: (cmd, args) => {
        ghCalls.push({ cmd, args });
        const dirIdx = args.indexOf("--dir");
        fs.writeFileSync(path.join(args[dirIdx + 1], "kg.mjs"), v3);
        return { status: 0, stdout: "ok", stderr: "" };
      },
    });
    const ghRes = await runSelfUpdate(ghIo, parseArgv(["update", "--repo", "o/r"], {}, false));
    expect(ghRes.source).toBe("github");
    expect(ghRes.status).toBe("updated");
    expect(ghCalls[0]).toEqual({
      cmd: "gh",
      args: ["release", "download", "--repo", "o/r", "--pattern", "kg.mjs", "--dir", expect.any(String), "--clobber"],
    });

    // Explicit --source github uses DEFAULT_GITHUB_REPO when --repo omitted, and handles empty stderr
    const ghFailCalls: string[][] = [];
    const ghFailIo = makeIo({
      scriptPath,
      runExternal: (_cmd, args) => {
        ghFailCalls.push(args);
        return { status: 1, stdout: "", stderr: "   " };
      },
    });
    await expect(
      runSelfUpdate(ghFailIo, parseArgv(["update", "--source", "github"], {}, false)),
    ).rejects.toMatchObject({
      code: "UPDATE_ERROR",
      message: expect.stringContaining("no kg.mjs release asset found"),
      hint: expect.stringContaining("gh auth login"),
    });
    expect(ghFailCalls[0]).toContain("terrybuck/locally_hosted_kg");
  });
});
