import crypto from "node:crypto";
import type http from "node:http";

export interface AuthConfig {
  token?: string;
}

export interface AuthFailure {
  status: 401;
  headers: Record<string, string>;
  payload: { error: "UNAUTHORIZED"; message: string };
}

export type AuthResult = { ok: true } | ({ ok: false } & AuthFailure);

export function resolveAuthConfig(env: NodeJS.ProcessEnv): AuthConfig {
  const token = env.KG_API_TOKEN?.trim();
  return token ? { token } : {};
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
