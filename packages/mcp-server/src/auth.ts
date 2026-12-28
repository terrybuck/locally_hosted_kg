import crypto from "node:crypto";
import type http from "node:http";

export interface AuthConfig {
  token?: string;
  adminToken?: string;
}

export interface AuthFailure {
  status: 401 | 403;
  headers: Record<string, string>;
  payload: { error: "UNAUTHORIZED" | "ADMIN_DISABLED"; message: string };
}

export type AuthResult = { ok: true } | ({ ok: false } & AuthFailure);

function normalizeConfiguredToken(raw: string | undefined, envName: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${envName} must not be whitespace-only`);
  }
  return trimmed;
}

export function resolveAuthConfig(env: NodeJS.ProcessEnv): AuthConfig {
  const token = normalizeConfiguredToken(env.KG_API_TOKEN, "KG_API_TOKEN");
  const adminToken = normalizeConfiguredToken(env.KG_ADMIN_TOKEN, "KG_ADMIN_TOKEN");
  if (env.KG_REQUIRE_AUTH === "true" && !token) {
    throw new Error("KG_REQUIRE_AUTH=true requires a non-empty KG_API_TOKEN");
  }
  const config: AuthConfig = {};
  if (token) config.token = token;
  if (adminToken) config.adminToken = adminToken;
  return config;
}

export function parseRequestPathname(rawUrl: string | undefined): string | undefined {
  const input = rawUrl ?? "/";
  if (!input.startsWith("/") || input.startsWith("//")) return undefined;
  try {
    return new URL(input, "http://127.0.0.1").pathname;
  } catch {
    return undefined;
  }
}

export function extractBearerToken(headerValue: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw) return undefined;
  const match = /^bearer\s+(.+)$/i.exec(raw.trim());
  const token = match?.[1]?.trim();
  return token || undefined;
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  return crypto.timingSafeEqual(sha256Digest(provided), sha256Digest(expected));
}

export function isAuthorizedRequest(
  headers: http.IncomingHttpHeaders,
  config: AuthConfig,
): boolean {
  if (!config.token) return true;
  const provided = extractBearerToken(headers.authorization);
  if (!provided) return false;
  return timingSafeTokenEqual(provided, config.token);
}

export function checkHttpAuth(
  headers: http.IncomingHttpHeaders,
  config: AuthConfig,
): AuthResult {
  if (isAuthorizedRequest(headers, config)) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 401,
    headers: { "WWW-Authenticate": 'Bearer realm="repo-graphs"' },
    payload: {
      error: "UNAUTHORIZED",
      message: "Missing or invalid Bearer token. Set KG_TOKEN or pass Authorization: Bearer <token>.",
    },
  };
}

export function checkAdminAuth(
  headers: http.IncomingHttpHeaders,
  config: AuthConfig,
): AuthResult {
  if (!config.adminToken) {
    return {
      ok: false,
      status: 403,
      headers: {},
      payload: {
        error: "ADMIN_DISABLED",
        message: "HTTP decision approval is disabled. Configure KG_ADMIN_TOKEN on the server.",
      },
    };
  }
  const provided = extractBearerToken(headers.authorization);
  if (provided && timingSafeTokenEqual(provided, config.adminToken)) {
    return { ok: true };
  }
  return {
    ok: false,
    status: 401,
    headers: { "WWW-Authenticate": 'Bearer realm="repo-graphs-admin"' },
    payload: {
      error: "UNAUTHORIZED",
      message: "Missing or invalid admin Bearer token.",
    },
  };
}
