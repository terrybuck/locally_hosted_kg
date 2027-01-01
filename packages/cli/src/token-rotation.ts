import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type RotationTarget = "api" | "admin" | "both";

export interface RotateTokensOptions {
  target?: RotationTarget;
  graceHours?: number;
  revokePreviousOnly?: boolean;
  nowMs?: number;
  generate?: () => string;
}

export interface RotatedSlotInfo {
  token: string;
  previousKept: boolean;
  previousExpiresAt: string | null;
}

export interface RotateTokensResult {
  updatedContent: string;
  rotated: {
    api?: RotatedSlotInfo;
    admin?: RotatedSlotInfo;
  };
  revokedPrevious: string[];
}

export interface RotateTokensFileResult extends RotateTokensResult {
  envPath: string;
  dryRun: boolean;
}

const ENV_LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

export function generateToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseDotEnv(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = ENV_LINE_RE.exec(line);
    if (!match) continue;
    values.set(match[1], unquoteEnvValue(match[2]));
  }
  return values;
}

function detectLineEnding(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

export function upsertDotEnv(content: string, updates: Record<string, string>): string {
  const eol = detectLineEnding(content);
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];
  const seen = new Set<string>();

  const nextLines = lines.map((line) => {
    const match = ENV_LINE_RE.exec(line);
    if (!match) return line;
    const key = match[1];
    if (!Object.hasOwn(updates, key)) return line;
    seen.add(key);
    return `${key}=${updates[key]}`;
  });

  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) {
      nextLines.push(`${key}=${value}`);
    }
  }

  return `${nextLines.join(eol).replace(/(?:\r?\n)+$/, "")}${eol}`;
}

function validateGraceHours(graceHours: number): number {
  if (!Number.isFinite(graceHours) || graceHours < 0) {
    throw new Error("--grace-hours must be a non-negative number");
  }
  return graceHours;
}

function applySlotRotation(
  current: Map<string, string>,
  updates: Record<string, string>,
  slot: { primaryKey: string; previousKey: string; expiresKey: string },
  graceHours: number,
  nowMs: number,
  generate: () => string,
): RotatedSlotInfo {
  const oldToken = (current.get(slot.primaryKey) ?? "").trim();
  const nextToken = generate();
  updates[slot.primaryKey] = nextToken;

  if (oldToken && graceHours > 0) {
    const expiresAt = new Date(nowMs + graceHours * 3_600_000).toISOString();
    updates[slot.previousKey] = oldToken;
    updates[slot.expiresKey] = expiresAt;
    return { token: nextToken, previousKept: true, previousExpiresAt: expiresAt };
  }

  updates[slot.previousKey] = "";
  updates[slot.expiresKey] = "";
  return { token: nextToken, previousKept: false, previousExpiresAt: null };
}

function collectRevokeUpdates(
  target: RotationTarget,
  updates: Record<string, string>,
  revokedPrevious: string[],
): void {
  if (target === "api" || target === "both") {
    updates.KG_API_TOKEN_PREVIOUS = "";
    updates.KG_API_TOKEN_PREVIOUS_EXPIRES_AT = "";
    revokedPrevious.push("KG_API_TOKEN_PREVIOUS");
  }
  if (target === "admin" || target === "both") {
    updates.KG_ADMIN_TOKEN_PREVIOUS = "";
    updates.KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT = "";
    revokedPrevious.push("KG_ADMIN_TOKEN_PREVIOUS");
  }
}

export function rotateTokensInEnvContent(
  content: string,
  options: RotateTokensOptions = {},
): RotateTokensResult {
  const target: RotationTarget = options.target ?? "api";
  const graceHours = validateGraceHours(options.graceHours ?? 24);
  const nowMs = options.nowMs ?? Date.now();
  const generate = options.generate ?? generateToken;
  const current = parseDotEnv(content);
  const updates: Record<string, string> = {};
  const rotated: RotateTokensResult["rotated"] = {};
  const revokedPrevious: string[] = [];

  if (options.revokePreviousOnly) {
    collectRevokeUpdates(target, updates, revokedPrevious);
    return { updatedContent: upsertDotEnv(content, updates), rotated, revokedPrevious };
  }

  if (target === "api" || target === "both") {
    rotated.api = applySlotRotation(
      current,
      updates,
      {
        primaryKey: "KG_API_TOKEN",
        previousKey: "KG_API_TOKEN_PREVIOUS",
        expiresKey: "KG_API_TOKEN_PREVIOUS_EXPIRES_AT",
      },
      graceHours,
      nowMs,
      generate,
    );
  }

  if (target === "admin" || target === "both") {
    rotated.admin = applySlotRotation(
      current,
      updates,
      {
        primaryKey: "KG_ADMIN_TOKEN",
        previousKey: "KG_ADMIN_TOKEN_PREVIOUS",
        expiresKey: "KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT",
      },
      graceHours,
      nowMs,
      generate,
    );
  }

  return { updatedContent: upsertDotEnv(content, updates), rotated, revokedPrevious };
}

export function rotateTokensFile(
  envPath: string,
  options: RotateTokensOptions & { dryRun?: boolean } = {},
): RotateTokensFileResult {
  const resolved = path.resolve(envPath);
  const existing = fs.existsSync(resolved) ? fs.readFileSync(resolved, "utf8") : "";
  const result = rotateTokensInEnvContent(existing, options);
  const dryRun = Boolean(options.dryRun);

  if (!dryRun) {
    fs.writeFileSync(resolved, result.updatedContent, { encoding: "utf8", mode: 0o600 });
  }

  return { ...result, envPath: resolved, dryRun };
}
