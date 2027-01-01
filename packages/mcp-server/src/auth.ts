import crypto from "node:crypto";
import type http from "node:http";

export interface AuthConfig {
  token?: string;
  previousToken?: string;
  previousTokenExpiresAt?: string;
  adminToken?: string;
  previousAdminToken?: string;
  previousAdminTokenExpiresAt?: string;
}

export interface AuthRotationStatus {
  api_previous_active: boolean;
  api_previous_expires_at: string | null;
  admin_configured: boolean;
  admin_previous_active: boolean;
  admin_previous_expires_at: string | null;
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

function normalizeOptionalTimestamp(raw: string | undefined, envName: string): string | undefined {
  const trimmed = normalizeConfiguredToken(raw, envName);
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`${envName} must be a valid ISO-8601 timestamp`);
  }
  return new Date(ms).toISOString();
}

export function resolveAuthConfig(env: NodeJS.ProcessEnv): AuthConfig {
  const token = normalizeConfiguredToken(env.KG_API_TOKEN, "KG_API_TOKEN");
  const previousToken = normalizeConfiguredToken(env.KG_API_TOKEN_PREVIOUS, "KG_API_TOKEN_PREVIOUS");
  const previousTokenExpiresAt = normalizeOptionalTimestamp(
    env.KG_API_TOKEN_PREVIOUS_EXPIRES_AT,
    "KG_API_TOKEN_PREVIOUS_EXPIRES_AT",
  );
  const adminToken = normalizeConfiguredToken(env.KG_ADMIN_TOKEN, "KG_ADMIN_TOKEN");
  const previousAdminToken = normalizeConfiguredToken(
    env.KG_ADMIN_TOKEN_PREVIOUS,
    "KG_ADMIN_TOKEN_PREVIOUS",
  );
  const previousAdminTokenExpiresAt = normalizeOptionalTimestamp(
    env.KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT,
    "KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT",
  );
  if (env.KG_REQUIRE_AUTH === "true" && !token) {
    throw new Error("KG_REQUIRE_AUTH=true requires a non-empty KG_API_TOKEN");
  }
  const config: AuthConfig = {};
  if (token) config.token = token;
  if (previousToken) config.previousToken = previousToken;
  if (previousTokenExpiresAt) config.previousTokenExpiresAt = previousTokenExpiresAt;
  if (adminToken) config.adminToken = adminToken;
  if (previousAdminToken) config.previousAdminToken = previousAdminToken;
  if (previousAdminTokenExpiresAt) config.previousAdminTokenExpiresAt = previousAdminTokenExpiresAt;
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

export function isPreviousTokenActive(
  previousToken: string | undefined,
  expiresAt: string | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!previousToken) return false;
  if (!expiresAt) return true;
  return nowMs < Date.parse(expiresAt);
}

function matchesTokenSlot(
  provided: string,
  primary: string,
  previous: string | undefined,
  previousExpiresAt: string | undefined,
  nowMs: number,
): boolean {
  const primaryMatch = timingSafeTokenEqual(provided, primary);
  if (!previous || !isPreviousTokenActive(previous, previousExpiresAt, nowMs)) {
    return primaryMatch;
  }
  const previousMatch = timingSafeTokenEqual(provided, previous);
  return primaryMatch || previousMatch;
}

export function getAuthRotationStatus(
  config: AuthConfig,
  nowMs: number = Date.now(),
): AuthRotationStatus {
  const apiActive = isPreviousTokenActive(config.previousToken, config.previousTokenExpiresAt, nowMs);
  const adminActive = isPreviousTokenActive(
    config.previousAdminToken,
    config.previousAdminTokenExpiresAt,
    nowMs,
  );
  return {
    api_previous_active: apiActive,
    api_previous_expires_at: apiActive ? (config.previousTokenExpiresAt ?? null) : null,
    admin_configured: Boolean(config.adminToken),
    admin_previous_active: adminActive,
    admin_previous_expires_at: adminActive ? (config.previousAdminTokenExpiresAt ?? null) : null,
  };
}

export function isAuthorizedRequest(
  headers: http.IncomingHttpHeaders,
  config: AuthConfig,
  nowMs: number = Date.now(),
): boolean {
  if (!config.token) return true;
  const provided = extractBearerToken(headers.authorization);
  if (!provided) return false;
  return matchesTokenSlot(
    provided,
    config.token,
    config.previousToken,
    config.previousTokenExpiresAt,
    nowMs,
  );
}

export function checkHttpAuth(
  headers: http.IncomingHttpHeaders,
  config: AuthConfig,
  nowMs: number = Date.now(),
): AuthResult {
  if (isAuthorizedRequest(headers, config, nowMs)) {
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
  nowMs: number = Date.now(),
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
  if (
    provided &&
    matchesTokenSlot(
      provided,
      config.adminToken,
      config.previousAdminToken,
      config.previousAdminTokenExpiresAt,
      nowMs,
    )
  ) {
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
