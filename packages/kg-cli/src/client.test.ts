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
import { runCli } from "./run.js";
import { KgCliError, type CliIo } from "./types.js";
import { maybeAutoUpdate, runSelfUpdate, sha256Hex } from "./updater.js";

function readHeader(init: RequestInit | undefined, name: string): string | null {
  return new Headers(init?.headers).get(name);
}

describe("kg-cli authentication headers and 401 handling", () => {
  it("builds Bearer and Cloudflare Access headers from env and --token", () => {
    expect(buildAuthHeaders({})).toEqual({});
    expect(buildAuthHeaders({ token: "secret" })).toEqual({ Authorization: "Bearer secret" });
    expect(buildAuthHeaders({ cfAccessClientId: "only-id" })).toEqual({});
    expect(buildAuthHeaders({ cfAccessClientSecret: "only-secret" })).toEqual({});
    expect(
      buildAuthHeaders({
        token: "tok",
        cfAccessClientId: "cf-id",
        cfAccessClientSecret: "cf-secret",
      }),
    ).toEqual({
      Authorization: "Bearer tok",
      "CF-Access-Client-Id": "cf-id",
      "CF-Access-Client-Secret": "cf-secret",
    });

    const fromEnv = parseArgv(
      ["health"],
      {
        KG_TOKEN: "  env-tok  ",
        KG_CF_ACCESS_CLIENT_ID: "  id-1  ",
        KG_CF_ACCESS_CLIENT_SECRET: "  sec-1  ",
      },
      false,
    );
    expect(fromEnv.global.token).toBe("env-tok");
    expect(fromEnv.global.cfAccessClientId).toBe("id-1");
    expect(fromEnv.global.cfAccessClientSecret).toBe("sec-1");

    const fromFlag = parseArgv(["--token", "  flag-tok  ", "health"], { KG_TOKEN: "env-tok" }, false);
    expect(fromFlag.global.token).toBe("flag-tok");

    const blankFlag = parseArgv(["--token", "   ", "health"], { KG_TOKEN: "env-tok" }, false);
    expect(blankFlag.global.token).toBeUndefined();
  });

  it("merges auth headers with request headers across all client calls", async () => {
    const seen: Array<{ url: string; auth: string | null; cfId: string | null; cfSecret: string | null; contentType: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seen.push({
        url,
        auth: readHeader(init, "authorization"),
        cfId: readHeader(init, "cf-access-client-id"),
        cfSecret: readHeader(init, "cf-access-client-secret"),
        contentType: readHeader(init, "content-type"),
      });
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok", auth_required: true }), { status: 200 });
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
      expect(req.auth).toBe("Bearer my-token");
      expect(req.cfId).toBe("cf-id");
      expect(req.cfSecret).toBe("cf-sec");
    }
    expect(seen.find((r) => r.url.endsWith("/mcp"))?.contentType).toBe("application/json");
    expect(seen.find((r) => r.url.endsWith("/restore"))?.contentType).toBe("application/json");
  });

  it("classifies HTTP 401 responses as AUTH_ERROR with actionable hint", async () => {
    const unauthorizedFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: "UNAUTHORIZED", message: "Missing token" }), { status: 401 });
    const opts: ClientCallOpts = { fetchImpl: unauthorizedFetch, timeoutMs: 5000 };

    const expectAuthErr = async (promise: Promise<unknown>) => {
      try {
        await promise;
        throw new Error("Expected AUTH_ERROR");
      } catch (err) {
        expect(err).toBeInstanceOf(KgCliError);
        const e = err as KgCliError;
        expect(e.code).toBe("AUTH_ERROR");
        expect(e.exitCode).toBe(1);
        expect(e.message).toContain("HTTP 401");
        expect(e.hint).toContain("KG_TOKEN");
      }
    };

    await expectAuthErr(fetchHealth("https://kg.example.com", opts));
    await expectAuthErr(fetchCliVersion("https://kg.example.com", opts));
    await expectAuthErr(downloadCliBundle("https://kg.example.com", opts));
    await expectAuthErr(fetchServerTools("https://kg.example.com", opts));
    await expectAuthErr(fetchGraphBackup("https://kg.example.com", "demo", opts));
    await expectAuthErr(postGraphRestore("https://kg.example.com", "demo", "", false, opts));

    const empty401Opts: ClientCallOpts = {
      fetchImpl: async () => new Response("", { status: 401 }),
      timeoutMs: 5000,
    };
    await expectAuthErr(fetchHealth("https://kg.example.com", empty401Opts));
  });

  it("forwards auth headers through runCli and self-updater", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-auth-cli-"));
    try {
      const scriptPath = path.join(tmpDir, "kg");
      const v1 = Buffer.from("#!/usr/bin/env node\n// v1\n", "utf8");
      const v2 = Buffer.from("#!/usr/bin/env node\n// v2\n", "utf8");
      const v2Sha = sha256Hex(v2);
      fs.writeFileSync(scriptPath, v1);

      const authHeadersSeen: string[] = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const auth = readHeader(init, "authorization") ?? "";
        authHeadersSeen.push(auth);
        if (auth !== "Bearer secret-42") {
          return new Response(JSON.stringify({ error: "UNAUTHORIZED" }), { status: 401 });
        }
        const url = String(input);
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

      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (s) => stdout.push(s),
        stderr: (s) => stderr.push(s),
        readStdin: async () => "",
        isTty: false,
        cwd: tmpDir,
        env: { KG_URL: "https://kg.example.com", KG_TOKEN: "secret-42", KG_CACHE_DIR: tmpDir },
        scriptPath,
        execSelf: () => 0,
        runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
        now: () => 500_000,
        fetchImpl: mockFetch,
      };

      const exitCode = await runCli(["health", "--no-update"], io);
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout.join("")).auth_required).toBe(true);

      const parsedUpdate = parseArgv(["update", "--source", "server", "--check"], io.env, false);
      const report = await runSelfUpdate(io, parsedUpdate);
      expect(report.status).toBe("update_available");

      const parsedAuto = parseArgv(["frontier"], io.env, false);
      const autoCode = await maybeAutoUpdate(io, parsedAuto, ["frontier"]);
      expect(autoCode).toBe(0);

      expect(authHeadersSeen.length).toBeGreaterThanOrEqual(4);
      expect(authHeadersSeen.every((h) => h === "Bearer secret-42")).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
