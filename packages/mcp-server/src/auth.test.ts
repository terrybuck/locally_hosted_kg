import { describe, expect, it } from "vitest";
import {
  checkHttpAuth,
  extractBearerToken,
  isAuthorizedRequest,
  resolveAuthConfig,
  timingSafeTokenEqual,
} from "./auth.js";

describe("mcp-server Bearer token auth", () => {
  it("resolves auth config from KG_API_TOKEN and ignores blank values", () => {
    expect(resolveAuthConfig({})).toEqual({});
    expect(resolveAuthConfig({ KG_API_TOKEN: "   " })).toEqual({});
    expect(resolveAuthConfig({ KG_API_TOKEN: "  secret-123  " })).toEqual({ token: "secret-123" });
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
});
