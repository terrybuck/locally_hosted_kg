import http from "node:http";
import type { GraphStore } from "@repo-graphs/core";
import { describe, expect, it } from "vitest";
import {
  checkAdminAuth,
  checkHttpAuth,
  extractBearerToken,
  getAuthRotationStatus,
  isAuthorizedRequest,
  isPreviousTokenActive,
  parseRequestPathname,
  resolveAuthConfig,
  timingSafeTokenEqual,
} from "./auth.js";
import { createHttpRequestHandler } from "./index.js";

describe("mcp-server Bearer token auth", () => {
  it("resolves auth config, rejects whitespace-only tokens, and enforces KG_REQUIRE_AUTH", () => {
    expect(resolveAuthConfig({})).toEqual({});
    expect(resolveAuthConfig({ KG_API_TOKEN: "" })).toEqual({});
    expect(resolveAuthConfig({ KG_API_TOKEN: "  secret-123  " })).toEqual({ token: "secret-123" });
    expect(() => resolveAuthConfig({ KG_API_TOKEN: "   " })).toThrow(/whitespace-only/);
    expect(() => resolveAuthConfig({ KG_REQUIRE_AUTH: "true" })).toThrow(/KG_REQUIRE_AUTH=true/);
    expect(() => resolveAuthConfig({ KG_REQUIRE_AUTH: "true", KG_API_TOKEN: "" })).toThrow(/KG_REQUIRE_AUTH=true/);
    expect(resolveAuthConfig({ KG_REQUIRE_AUTH: "true", KG_API_TOKEN: "good-token" })).toEqual({
      token: "good-token",
    });
  });

  it("parses request pathnames safely without relying on untrusted Host headers", () => {
    expect(parseRequestPathname(undefined)).toBe("/");
    expect(parseRequestPathname("/health")).toBe("/health");
    expect(parseRequestPathname("/mcp?foo=bar")).toBe("/mcp");
    expect(parseRequestPathname("/graphs/demo/backup")).toBe("/graphs/demo/backup");
    expect(parseRequestPathname("//a:b:c")).toBeUndefined();
    expect(parseRequestPathname("http://evil.example/mcp")).toBeUndefined();
    expect(parseRequestPathname("relative/path")).toBeUndefined();
  });

  it("extracts Bearer tokens case-insensitively and rejects malformed headers", () => {
    expect(extractBearerToken(undefined)).toBeUndefined();
    expect(extractBearerToken("")).toBeUndefined();
    expect(extractBearerToken("Basic abc123")).toBeUndefined();
    expect(extractBearerToken("Bearer")).toBeUndefined();
    expect(extractBearerToken("Bearer   ")).toBeUndefined();
    expect(extractBearerToken("Bearer my-token")).toBe("my-token");
    expect(extractBearerToken("  bearer   my-token  ")).toBe("my-token");
    expect(extractBearerToken(["BEARER array-token", "Bearer second"])).toBe("array-token");
    expect(extractBearerToken([])).toBeUndefined();
  });

  it("compares tokens safely regardless of length differences", () => {
    expect(timingSafeTokenEqual("abc", "abc")).toBe(true);
    expect(timingSafeTokenEqual("abc", "abd")).toBe(false);
    expect(timingSafeTokenEqual("short", "much-longer-token")).toBe(false);
  });

  it("allows all requests when auth is disabled", () => {
    const config = resolveAuthConfig({});
    expect(isAuthorizedRequest({}, config)).toBe(true);
    expect(checkHttpAuth({}, config)).toEqual({ ok: true });
  });

  it("enforces Bearer auth when KG_API_TOKEN is configured", () => {
    const config = resolveAuthConfig({ KG_API_TOKEN: "top-secret-token" });

    expect(isAuthorizedRequest({}, config)).toBe(false);
    expect(isAuthorizedRequest({ authorization: "Bearer wrong-token" }, config)).toBe(false);
    expect(isAuthorizedRequest({ authorization: "Basic dXNlcjpwYXNz" }, config)).toBe(false);
    expect(isAuthorizedRequest({ authorization: "Bearer top-secret-token" }, config)).toBe(true);

    const denied = checkHttpAuth({ authorization: "Bearer wrong" }, config);
    expect(denied).toEqual({
      ok: false,
      status: 401,
      headers: { "WWW-Authenticate": 'Bearer realm="repo-graphs"' },
      payload: {
        error: "UNAUTHORIZED",
        message: "Missing or invalid Bearer token. Set KG_TOKEN or pass Authorization: Bearer <token>.",
      },
    });

    expect(checkHttpAuth({ authorization: "Bearer top-secret-token" }, config)).toEqual({
      ok: true,
    });
  });

  it("wires HTTP router auth redaction, 401 enforcement, and malformed URL handling cleanly", async () => {
    const fakeStore = {
      ping: async () => true,
      eventLog: { listGraphDirs: () => [] },
      db: { list: async () => [] },
    } as unknown as GraphStore;

    const server = http.createServer(
      createHttpRequestHandler(fakeStore, {
        defaultGraph: "repo_graphs",
        enableDecisionApprovalTool: false,
        authConfig: { token: "router-secret" },
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Unauthenticated /health redacts graphs and cli metadata
      const hUnauth = await fetch(`${base}/health`);
      expect(hUnauth.status).toBe(200);
      expect(await hUnauth.json()).toEqual({ status: "ok", auth_required: true });

      // Authenticated /health returns full metadata
      const hAuth = await fetch(`${base}/health`, {
        headers: { Authorization: "Bearer router-secret" },
      });
      expect(hAuth.status).toBe(200);
      const hAuthJson = (await hAuth.json()) as Record<string, unknown>;
      expect(hAuthJson.status).toBe("ok");
      expect(hAuthJson.auth_required).toBe(true);
      expect(hAuthJson.auth_rotation).toEqual({
        api_previous_active: false,
        api_previous_expires_at: null,
        admin_configured: false,
        admin_previous_active: false,
        admin_previous_expires_at: null,
      });
      expect(hAuthJson.default_graph).toBe("repo_graphs");
      expect(Array.isArray(hAuthJson.graphs)).toBe(true);

      // All protected endpoints reject missing/wrong token with 401 + WWW-Authenticate
      for (const [method, endpoint] of [
        ["POST", "/mcp"],
        ["GET", "/cli/version"],
        ["GET", "/cli/kg.mjs"],
        ["GET", "/graphs/demo/backup"],
        ["POST", "/graphs/demo/restore"],
        ["GET", "/unknown"],
      ] as const) {
        const res = await fetch(`${base}${endpoint}`, { method });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain("Bearer");
      }

      // Malformed path (//a:b:c) returns 400 without crashing the server
      const rawStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, method: "GET", path: "//a:b:c", headers: { Host: "bad host:!!!" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(rawStatus).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports zero-downtime previous API and admin tokens with expiry enforcement", () => {
    const now = Date.parse("2027-01-01T12:00:00.000Z");
    const futureIso = "2027-01-02T12:00:00.000Z";
    const pastIso = "2026-12-31T12:00:00.000Z";

    expect(() =>
      resolveAuthConfig({
        KG_API_TOKEN: "new-api",
        KG_API_TOKEN_PREVIOUS_EXPIRES_AT: "not-a-date",
      }),
    ).toThrow(/valid ISO-8601/);

    const activeConfig = resolveAuthConfig({
      KG_API_TOKEN: "new-api",
      KG_API_TOKEN_PREVIOUS: "old-api",
      KG_API_TOKEN_PREVIOUS_EXPIRES_AT: futureIso,
      KG_ADMIN_TOKEN: "new-admin",
      KG_ADMIN_TOKEN_PREVIOUS: "old-admin",
      KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT: futureIso,
    });

    expect(isPreviousTokenActive("old-api", undefined, now)).toBe(true);
    expect(isPreviousTokenActive(undefined, futureIso, now)).toBe(false);
    expect(isAuthorizedRequest({ authorization: "Bearer new-api" }, activeConfig, now)).toBe(true);
    expect(isAuthorizedRequest({ authorization: "Bearer old-api" }, activeConfig, now)).toBe(true);
    expect(isAuthorizedRequest({ authorization: "Bearer wrong" }, activeConfig, now)).toBe(false);
    expect(checkAdminAuth({ authorization: "Bearer new-admin" }, activeConfig, now)).toEqual({
      ok: true,
    });
    expect(checkAdminAuth({ authorization: "Bearer old-admin" }, activeConfig, now)).toEqual({
      ok: true,
    });
    expect(getAuthRotationStatus(activeConfig, now)).toEqual({
      api_previous_active: true,
      api_previous_expires_at: futureIso,
      admin_configured: true,
      admin_previous_active: true,
      admin_previous_expires_at: futureIso,
    });

    const expiredConfig = resolveAuthConfig({
      KG_API_TOKEN: "new-api",
      KG_API_TOKEN_PREVIOUS: "old-api",
      KG_API_TOKEN_PREVIOUS_EXPIRES_AT: pastIso,
      KG_ADMIN_TOKEN: "new-admin",
      KG_ADMIN_TOKEN_PREVIOUS: "old-admin",
      KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT: pastIso,
    });

    expect(isAuthorizedRequest({ authorization: "Bearer new-api" }, expiredConfig, now)).toBe(true);
    expect(isAuthorizedRequest({ authorization: "Bearer old-api" }, expiredConfig, now)).toBe(false);
    expect(checkAdminAuth({ authorization: "Bearer old-admin" }, expiredConfig, now).ok).toBe(false);
    expect(getAuthRotationStatus(expiredConfig, now)).toEqual({
      api_previous_active: false,
      api_previous_expires_at: null,
      admin_configured: true,
      admin_previous_active: false,
      admin_previous_expires_at: null,
    });
  });
});
