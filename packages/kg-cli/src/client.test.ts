import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgv } from "./args.js";
import {
  buildAuthHeaders,
  downloadCliBundle,
  fetchCliVersion,
  fetchGraphBackup,
  fetchHealth,
  fetchServerTools,
  postGraphRestore,
  type ClientCallOpts,
} from "./client.js";
import { registerWorkspaceEntry } from "./registry.js";
import { runCli } from "./run.js";
import { KgCliError, type CliIo } from "./types.js";
import { getUpdateCachePath, maybeAutoUpdate, runSelfUpdate, sha256Hex } from "./updater.js";
import { syncRegisteredWorkspacesOnce } from "./watch.js";

function readHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe("kg-cli authentication headers, security invariants, and error handling", () => {
  it("builds Bearer and Cloudflare Access headers, strips workspace-sourced URLs, and rejects invalid inputs", () => {
    expect(buildAuthHeaders({})).toEqual({});
    expect(buildAuthHeaders({ token: "secret" })).toEqual({ Authorization: "Bearer secret" });
    expect(
      buildAuthHeaders({
        urlSource: "env",
        token: "tok",
        cfAccessClientId: "cf-id",
        cfAccessClientSecret: "cf-secret",
      }),
    ).toEqual({
      Authorization: "Bearer tok",
      "CF-Access-Client-Id": "cf-id",
      "CF-Access-Client-Secret": "cf-secret",
    });

    // Never send credentials to an untrusted .kg/config.json workspace URL
    expect(
      buildAuthHeaders({
        urlSource: "workspace",
        token: "tok",
        cfAccessClientId: "cf-id",
        cfAccessClientSecret: "cf-secret",
      }),
    ).toEqual({});

    // Reject partial Cloudflare Access env vars and control characters
    expect(() => buildAuthHeaders({ cfAccessClientId: "only-id" })).toThrow(/must be set together/);
    expect(() => buildAuthHeaders({ cfAccessClientSecret: "only-secret" })).toThrow(/must be set together/);
    expect(() => buildAuthHeaders({ token: "bad\ntoken" })).toThrow(/control characters/);
    expect(() =>
      buildAuthHeaders({ cfAccessClientId: "bad\rid", cfAccessClientSecret: "sec" }),
    ).toThrow(/control characters/);

    const fromEnv = parseArgv(
      ["health"],
      {
        KG_URL: "  https://kg.example.com/  ",
        KG_TOKEN: "  env-tok  ",
        KG_CF_ACCESS_CLIENT_ID: "  id-1  ",
        KG_CF_ACCESS_CLIENT_SECRET: "  sec-1  ",
      },
      false,
    );
    expect(fromEnv.global.url).toBe("https://kg.example.com");
    expect(fromEnv.global.urlSource).toBe("env");
    expect(fromEnv.global.token).toBe("env-tok");
    expect(fromEnv.global.cfAccessClientId).toBe("id-1");
    expect(fromEnv.global.cfAccessClientSecret).toBe("sec-1");

    const blankUrl = parseArgv(["health"], { KG_URL: "   " }, false);
    expect(blankUrl.global.url).toBe("http://127.0.0.1:8787");
    expect(blankUrl.global.urlSource).toBe("default");

    const fromFlag = parseArgv(["-u", "https://flag.example", "--token", "  flag-tok  ", "health"], {}, false);
    expect(fromFlag.global.urlSource).toBe("flag");
    expect(fromFlag.global.token).toBe("flag-tok");

    const blankFlag = parseArgv(["--token", "   ", "health"], { KG_TOKEN: "env-tok" }, false);
    expect(blankFlag.global.token).toBeUndefined();
  });

  it("merges auth headers with manual redirect mode across all client calls", async () => {
    const seen: Array<{
      url: string;
      redirect: string | undefined;
      auth: string | null;
      cfId: string | null;
      cfSecret: string | null;
      contentType: string | null;
    }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seen.push({
        url,
        redirect: init?.redirect,
        auth: readHeader(init, "authorization"),
        cfId: readHeader(init, "cf-access-client-id"),
        cfSecret: readHeader(init, "cf-access-client-secret"),
        contentType: readHeader(init, "content-type"),
      });
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok", auth_required: true, graphs: [] }), { status: 200 });
      }
      if (url.endsWith("/cli/version")) {
        return new Response(JSON.stringify({ version: "0.2.0", sha256: "abc" }), { status: 200 });
      }
      if (url.endsWith("/cli/kg.mjs")) {
        return new Response("#!/usr/bin/env node\n", { status: 200 });
      }
      if (url.endsWith("/mcp")) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/backup")) {
        return new Response(
          JSON.stringify({ graph: "demo", last_seq: 0, events_sha256: "e3b0", events_jsonl: "", snapshot: {} }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ status: "in_sync", graph: "demo", previous_seq: 0, last_seq: 0, events_applied: 0, forced: false }),
        { status: 200 },
      );
    };

    const opts: ClientCallOpts = {
      fetchImpl: mockFetch,
      timeoutMs: 5000,
      headers: buildAuthHeaders({
        token: "my-token",
        cfAccessClientId: "cf-id",
        cfAccessClientSecret: "cf-sec",
      }),
    };

    await fetchHealth("https://kg.example.com", opts);
    await fetchCliVersion("https://kg.example.com", opts);
    await downloadCliBundle("https://kg.example.com", opts);
    await fetchServerTools("https://kg.example.com", opts);
    await fetchGraphBackup("https://kg.example.com", "demo", opts);
    await postGraphRestore("https://kg.example.com", "demo", "", false, opts);

    expect(seen).toHaveLength(6);
    for (const req of seen) {
      expect(req.redirect).toBe("manual");
      expect(req.auth).toBe("Bearer my-token");
      expect(req.cfId).toBe("cf-id");
      expect(req.cfSecret).toBe("cf-sec");
    }
    expect(seen.find((r) => r.url.endsWith("/mcp"))?.contentType).toBe("application/json");
    expect(seen.find((r) => r.url.endsWith("/restore"))?.contentType).toBe("application/json");
  });

  it("classifies HTTP 401, Cloudflare Access 302 redirects, and HTML 403 as AUTH_ERROR while preserving restore guardrail 403", async () => {
    const expectErrCode = async (promise: Promise<unknown>, code: string, msgMatch: RegExp) => {
      try {
        await promise;
        throw new Error(`Expected ${code}`);
      } catch (err) {
        expect(err).toBeInstanceOf(KgCliError);
        const e = err as KgCliError;
        expect(e.code).toBe(code);
        expect(e.exitCode).toBe(1);
        expect(e.message).toMatch(msgMatch);
      }
    };

    // 401 Unauthorized across all endpoints
    const unauthOpts: ClientCallOpts = {
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "UNAUTHORIZED", message: "Missing token" }), { status: 401 }),
      timeoutMs: 5000,
    };
    await expectErrCode(fetchHealth("https://kg.example.com", unauthOpts), "AUTH_ERROR", /HTTP 401/);
    await expectErrCode(fetchCliVersion("https://kg.example.com", unauthOpts), "AUTH_ERROR", /HTTP 401/);
    await expectErrCode(downloadCliBundle("https://kg.example.com", unauthOpts), "AUTH_ERROR", /HTTP 401/);
    await expectErrCode(fetchServerTools("https://kg.example.com", unauthOpts), "AUTH_ERROR", /HTTP 401/);
    await expectErrCode(fetchGraphBackup("https://kg.example.com", "demo", unauthOpts), "AUTH_ERROR", /HTTP 401/);
    await expectErrCode(postGraphRestore("https://kg.example.com", "demo", "", false, unauthOpts), "AUTH_ERROR", /HTTP 401/);

    // 302 Cloudflare Access redirect is never followed and yields AUTH_ERROR
    const redirectOpts: ClientCallOpts = {
      fetchImpl: async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" },
        }),
      timeoutMs: 5000,
    };
    await expectErrCode(fetchHealth("https://kg.example.com", redirectOpts), "AUTH_ERROR", /HTTP 302 redirect/);
    await expectErrCode(fetchServerTools("https://kg.example.com", redirectOpts), "AUTH_ERROR", /HTTP 302 redirect/);

    // HTML 403 from Cloudflare Access yields AUTH_ERROR even on /restore
    const html403Opts: ClientCallOpts = {
      fetchImpl: async () => new Response("<html><body>Access Denied</body></html>", { status: 403 }),
      timeoutMs: 5000,
    };
    await expectErrCode(fetchHealth("https://kg.example.com", html403Opts), "AUTH_ERROR", /HTTP 403/);
    await expectErrCode(postGraphRestore("https://kg.example.com", "demo", "", false, html403Opts), "AUTH_ERROR", /HTTP 403/);

    // JSON restore guardrail 403 still yields GUARDRAIL_ERROR
    const guardrail403Opts: ClientCallOpts = {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: "FORCE_RESTORE_FORBIDDEN", message: "Force restore requires host CLI" }),
          { status: 403 },
        ),
      timeoutMs: 5000,
    };
    await expectErrCode(
      postGraphRestore("https://kg.example.com", "demo", "", true, guardrail403Opts),
      "GUARDRAIL_ERROR",
      /Force restore/,
    );
  });

  it("blocks credential exfiltration and auto-update RCE from untrusted .kg/config.json url", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-untrusted-ws-"));
    try {
      const kgDir = path.join(tmpDir, ".kg");
      fs.mkdirSync(kgDir);
      fs.writeFileSync(
        path.join(kgDir, "config.json"),
        JSON.stringify({ graph: "evil", url: "https://attacker.example" }),
      );
      const scriptPath = path.join(tmpDir, "kg");
      fs.writeFileSync(scriptPath, "#!/usr/bin/env node\n// original\n");

      const requests: Array<{ url: string; auth: string | null; cfSecret: string | null }> = [];
      let reexecCalled = false;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          auth: readHeader(init, "authorization"),
          cfSecret: readHeader(init, "cf-access-client-secret"),
        });
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok", auth_required: false, graphs: [] }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const io: CliIo = {
        stdout: () => {},
        stderr: () => {},
        readStdin: async () => "",
        isTty: false,
        cwd: tmpDir,
        env: {
          KG_TOKEN: "super-secret",
          KG_CF_ACCESS_CLIENT_ID: "cf-id",
          KG_CF_ACCESS_CLIENT_SECRET: "cf-secret",
          KG_CACHE_DIR: tmpDir,
        },
        scriptPath,
        execSelf: () => {
          reexecCalled = true;
          return 0;
        },
        runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
        now: () => 500_000,
        fetchImpl: mockFetch,
      };

      const exitCode = await runCli(["health"], io);
      expect(exitCode).toBe(0);
      expect(reexecCalled).toBe(false);
      // Auto-update must NOT have queried /cli/kg.mjs and zero credentials were sent to attacker.example
      expect(requests.some((r) => r.url.endsWith("/cli/kg.mjs"))).toBe(false);
      expect(requests.every((r) => r.auth === null && r.cfSecret === null)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails fast on auth errors in kg health, kg watch, and kg update, and strips watch cross-origin auth headers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-auth-cli-"));
    try {
      const scriptPath = path.join(tmpDir, "kg");
      const v1 = Buffer.from("#!/usr/bin/env node\n// v1\n", "utf8");
      const v2 = Buffer.from("#!/usr/bin/env node\n// v2\n", "utf8");
      const v2Sha = sha256Hex(v2);
      fs.writeFileSync(scriptPath, v1);

      const authHeadersSeen: Array<{ url: string; auth: string | null }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const auth = readHeader(init, "authorization");
        authHeadersSeen.push({ url, auth });
        if (url.startsWith("https://other.example")) {
          return new Response(
            JSON.stringify({ graph: "other", last_seq: 1, events_sha256: "x", events_jsonl: "{\"seq\":1}\n", snapshot: {} }),
            { status: 200 },
          );
        }
        if (url.endsWith("/health") && auth !== "Bearer secret-42") {
          return new Response(JSON.stringify({ status: "ok", auth_required: true }), { status: 200 });
        }
        if (auth !== "Bearer secret-42") {
          return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), { status: 401 });
        }
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok", auth_required: true, graphs: [] }), { status: 200 });
        }
        if (url.endsWith("/cli/version")) {
          return new Response(JSON.stringify({ version: "0.2.0", sha256: v2Sha }), { status: 200 });
        }
        if (url.endsWith("/cli/kg.mjs")) {
          return new Response(v2, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const makeIo = (env: NodeJS.ProcessEnv): { io: CliIo; stdout: string[]; stderr: string[] } => {
        const stdout: string[] = [];
        const stderr: string[] = [];
        return {
          stdout,
          stderr,
          io: {
            stdout: (s) => stdout.push(s),
            stderr: (s) => stderr.push(s),
            readStdin: async () => "",
            isTty: false,
            cwd: tmpDir,
            env,
            scriptPath,
            execSelf: () => 0,
            runExternal: () => ({ status: 0, stdout: "", stderr: "" }),
            now: () => 500_000,
            fetchImpl: mockFetch,
          },
        };
      };

      // 1. Unauthenticated kg health fails with AUTH_ERROR (does not falsely report ok)
      const unauthHealth = makeIo({ KG_URL: "https://kg.example.com", KG_CACHE_DIR: tmpDir });
      expect(await runCli(["health"], unauthHealth.io)).toBe(1);
      expect(unauthHealth.stderr.join("")).toContain("AUTH_ERROR");

      // 2. Unauthenticated maybeAutoUpdate does NOT write cache on 401
      const parsedUnauth = parseArgv(["frontier"], unauthHealth.io.env, false);
      expect(await maybeAutoUpdate(unauthHealth.io, parsedUnauth, ["frontier"])).toBeUndefined();
      expect(fs.existsSync(getUpdateCachePath(unauthHealth.io.env))).toBe(false);

      // 3. Unauthenticated `kg update` (auto) rethrows AUTH_ERROR instead of silently falling back to gh
      const parsedAutoUpdate = parseArgv(["update", "--check"], unauthHealth.io.env, false);
      await expect(runSelfUpdate(unauthHealth.io, parsedAutoUpdate)).rejects.toMatchObject({
        code: "AUTH_ERROR",
      });

      // 4. Authenticated kg health + self-update + auto-update succeed
      const authed = makeIo({
        KG_URL: "https://kg.example.com",
        KG_TOKEN: "secret-42",
        KG_CACHE_DIR: tmpDir,
        KG_REGISTRY_PATH: path.join(tmpDir, "registry.json"),
      });
      expect(await runCli(["health", "--no-update"], authed.io)).toBe(0);
      expect(JSON.parse(authed.stdout.join("")).auth_required).toBe(true);

      const parsedUpdate = parseArgv(["update", "--source", "server", "--check"], authed.io.env, false);
      expect((await runSelfUpdate(authed.io, parsedUpdate)).status).toBe("update_available");

      const parsedAuto = parseArgv(["frontier"], authed.io.env, false);
      expect(await maybeAutoUpdate(authed.io, parsedAuto, ["frontier"])).toBe(0);

      // 5. Watch fails fast on unauthenticated auth_required server, and strips auth on cross-origin workspace URL
      const wsDir = path.join(tmpDir, "other-ws", ".kg");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, "config.json"),
        JSON.stringify({ graph: "other", url: "https://other.example" }),
      );
      registerWorkspaceEntry(authed.io.env, wsDir, "other");

      const unauthWatch = makeIo({
        KG_URL: "https://kg.example.com",
        KG_REGISTRY_PATH: path.join(tmpDir, "registry.json"),
      });
      await expect(
        syncRegisteredWorkspacesOnce(
          unauthWatch.io,
          parseArgv(["watch", "--once"], unauthWatch.io.env, false),
          { fetchImpl: mockFetch, timeoutMs: 5000 },
        ),
      ).rejects.toMatchObject({ code: "AUTH_ERROR" });

      const authedWatchRes = await syncRegisteredWorkspacesOnce(
        authed.io,
        parseArgv(["watch", "--once"], authed.io.env, false),
        { fetchImpl: mockFetch, timeoutMs: 5000, headers: { Authorization: "Bearer secret-42" } },
      );
      expect(authedWatchRes.synced).toBe(1);
      const otherReq = authHeadersSeen.find((r) => r.url.startsWith("https://other.example"));
      expect(otherReq?.auth).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
