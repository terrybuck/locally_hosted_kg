import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildAuthHeaders, downloadCliBundle, fetchCliVersion, isAuthError } from "./client.js";
import { KgCliError, type CliIo, type ParsedInvocation } from "./types.js";
import {
  AUTO_UPDATE_TIMEOUT_MS,
  DEFAULT_GITHUB_REPO,
  DEFAULT_UPDATE_TTL_MS,
  KG_CLI_VERSION,
} from "./version.js";

const SKIP_AUTO_UPDATE_COMMANDS = new Set([
  "help",
  "version",
  "update",
  "self-update",
  "prompt",
  "instructions",
]);

export function sha256Hex(bytes: Buffer | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function readLocalScriptSha(scriptPath: string): string | undefined {
  try {
    return sha256Hex(fs.readFileSync(scriptPath));
  } catch {
    return undefined;
  }
}

export function isDevCheckoutPath(scriptPath: string): boolean {
  const normalized = scriptPath.replace(/\\/g, "/");
  return (
    normalized.endsWith("/packages/kg-cli/dist/kg.mjs") ||
    normalized.endsWith("/packages/kg-cli/dist/index.js") ||
    normalized.endsWith("/packages/kg-cli/src/index.ts")
  );
}

export function getUpdateCachePath(env: NodeJS.ProcessEnv): string {
  const baseDir = env.KG_CACHE_DIR || path.join(os.tmpdir(), "repo-graphs-kg-cli");
  return path.join(baseDir, "update-check.json");
}

export function isUpdateCacheFresh(
  cachePath: string,
  now: number,
  ttlMs: number,
  url: string,
): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
      checked_at?: number;
      url?: string;
    };
    return raw.url === url && typeof raw.checked_at === "number" && now - raw.checked_at < ttlMs;
  } catch {
    return false;
  }
}

export function writeUpdateCache(cachePath: string, now: number, url: string): void {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify({ checked_at: now, url }), "utf8");
  } catch {
    // Best-effort cache write only.
  }
}

export function validateBundleBytes(bytes: Buffer, expectedSha?: string): string {
  const header = bytes.subarray(0, 64).toString("utf8");
  if (!header.startsWith("#!/usr/bin/env node")) {
    throw new KgCliError("UPDATE_ERROR", "Downloaded CLI bundle is missing Node shebang header");
  }
  const actualSha = sha256Hex(bytes);
  if (expectedSha && actualSha !== expectedSha) {
    throw new KgCliError(
      "UPDATE_ERROR",
      `SHA-256 mismatch: expected ${expectedSha.slice(0, 12)}, got ${actualSha.slice(0, 12)}`,
    );
  }
  return actualSha;
}

export function atomicWriteExecutable(targetPath: string, bytes: Buffer): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, bytes, { mode: 0o755 });
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  try {
    fs.chmodSync(targetPath, 0o755);
  } catch {
    // Windows does not enforce POSIX chmod bits.
  }
}

function isInteractiveMetaSkip(parsed: ParsedInvocation): boolean {
  return (
    parsed.global.noUpdate ||
    parsed.global.help ||
    parsed.global.version ||
    parsed.global.urlSource === "workspace"
  );
}

function shouldSkipAutoUpdate(io: CliIo, parsed: ParsedInvocation): boolean {
  if (isInteractiveMetaSkip(parsed)) return true;
  if (io.env.KG_UPDATED_REEXEC === "1" || isDevCheckoutPath(io.scriptPath)) return true;
  return !parsed.command || SKIP_AUTO_UPDATE_COMMANDS.has(parsed.command);
}

async function fetchServerUpdateCandidate(io: CliIo, parsed: ParsedInvocation) {
  try {
    const info = await fetchCliVersion(parsed.global.url, {
      fetchImpl: io.fetchImpl,
      timeoutMs: AUTO_UPDATE_TIMEOUT_MS,
      headers: buildAuthHeaders(parsed.global),
    });
    return { info, authFailed: false };
  } catch (err) {
    return { info: undefined, authFailed: isAuthError(err) };
  }
}

function hasNewServerBundle(
  remote: { sha256: string } | undefined,
  localSha: string | undefined,
): remote is { version: string; sha256: string } {
  return Boolean(remote && localSha && remote.sha256 !== localSha);
}

export async function maybeAutoUpdate(
  io: CliIo,
  parsed: ParsedInvocation,
  rawArgs: string[],
): Promise<number | undefined> {
  if (shouldSkipAutoUpdate(io, parsed)) return undefined;

  const cachePath = getUpdateCachePath(io.env);
  if (isUpdateCacheFresh(cachePath, io.now(), DEFAULT_UPDATE_TTL_MS, parsed.global.url)) {
    return undefined;
  }

  const { info: remote, authFailed } = await fetchServerUpdateCandidate(io, parsed);
  if (authFailed) return undefined;
  writeUpdateCache(cachePath, io.now(), parsed.global.url);
  if (!hasNewServerBundle(remote, readLocalScriptSha(io.scriptPath))) return undefined;

  const bundle = await downloadCliBundle(parsed.global.url, {
    fetchImpl: io.fetchImpl,
    timeoutMs: parsed.global.timeoutMs,
    headers: buildAuthHeaders(parsed.global),
  });
  const verifiedSha = validateBundleBytes(bundle.bytes, remote.sha256);
  atomicWriteExecutable(io.scriptPath, bundle.bytes);
  io.stderr(`[kg] Updated CLI to v${remote.version} (${verifiedSha.slice(0, 8)}) from ${parsed.global.url}\n`);
  return io.execSelf(rawArgs, { KG_UPDATED_REEXEC: "1" });
}

interface UpdateCandidate {
  source: "server" | "github";
  version: string;
  sha256: string;
  bytes?: Buffer;
}

async function resolveServerCandidate(
  io: CliIo,
  parsed: ParsedInvocation,
  download: boolean,
): Promise<UpdateCandidate | undefined> {
  const opts = {
    fetchImpl: io.fetchImpl,
    timeoutMs: parsed.global.timeoutMs,
    headers: buildAuthHeaders(parsed.global),
  };
  const info = await fetchCliVersion(parsed.global.url, opts);
  if (!info) return undefined;
  if (!download) {
    return { source: "server", version: info.version, sha256: info.sha256 };
  }
  const bundle = await downloadCliBundle(parsed.global.url, opts);
  const verifiedSha = validateBundleBytes(bundle.bytes, info.sha256);
  return { source: "server", version: info.version, sha256: verifiedSha, bytes: bundle.bytes };
}

function resolveGithubCandidate(io: CliIo, repo: string): UpdateCandidate {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-gh-update-"));
  try {
    const res = io.runExternal("gh", [
      "release",
      "download",
      "--repo",
      repo,
      "--pattern",
      "kg.mjs",
      "--dir",
      tmpDir,
      "--clobber",
    ]);
    const filePath = path.join(tmpDir, "kg.mjs");
    if (res.status !== 0 || !fs.existsSync(filePath)) {
      const detail = res.stderr.trim() || "no kg.mjs release asset found";
      throw new KgCliError("UPDATE_ERROR", `GitHub release download failed for ${repo}: ${detail}`, {
        hint: "Ensure `gh auth login` is active and a release includes kg.mjs, or run `kg update --source server`.",
      });
    }
    const bytes = fs.readFileSync(filePath);
    const sha256 = validateBundleBytes(bytes);
    return { source: "github", version: "github-release", sha256, bytes };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function resolveAutoCandidate(
  io: CliIo,
  parsed: ParsedInvocation,
  repo: string,
  download: boolean,
): Promise<UpdateCandidate> {
  try {
    const serverCand = await resolveServerCandidate(io, parsed, download);
    if (serverCand) return serverCand;
  } catch (err) {
    if (isAuthError(err)) throw err;
    // Fall through to GitHub release source when local server is unavailable.
  }
  return resolveGithubCandidate(io, repo);
}

async function resolveUpdateCandidate(
  io: CliIo,
  parsed: ParsedInvocation,
  source: string,
  checkOnly: boolean,
): Promise<UpdateCandidate> {
  const repo = typeof parsed.flags.repo === "string" ? parsed.flags.repo : DEFAULT_GITHUB_REPO;
  if (source === "github") return resolveGithubCandidate(io, repo);
  if (source !== "server") return resolveAutoCandidate(io, parsed, repo, !checkOnly);
  const serverCand = await resolveServerCandidate(io, parsed, !checkOnly);
  if (serverCand) return serverCand;
  throw new KgCliError("UPDATE_ERROR", `KG server at ${parsed.global.url} does not expose /cli/version`);
}

function buildUpdateReport(
  status: "up_to_date" | "update_available" | "updated",
  candidate: UpdateCandidate,
  localSha: string | undefined,
  scriptPath: string,
): Record<string, unknown> {
  return {
    status,
    source: candidate.source,
    current_version: KG_CLI_VERSION,
    current_sha256: localSha ?? null,
    target_version: candidate.version,
    target_sha256: candidate.sha256,
    path: scriptPath,
  };
}

function assertInstallAllowed(scriptPath: string, force: boolean, bytes?: Buffer): Buffer {
  if (!force && isDevCheckoutPath(scriptPath)) {
    throw new KgCliError(
      "UPDATE_ERROR",
      "Refusing to overwrite local source checkout build without --force",
      { hint: "Run `npm run build` in repo_graphs, or pass `--force`." },
    );
  }
  if (!bytes) {
    throw new KgCliError("UPDATE_ERROR", "No CLI bundle bytes available to install");
  }
  return bytes;
}

export async function runSelfUpdate(
  io: CliIo,
  parsed: ParsedInvocation,
): Promise<Record<string, unknown>> {
  const checkOnly = parsed.flags.check === true;
  const force = parsed.flags.force === true;
  const source = typeof parsed.flags.source === "string" ? parsed.flags.source : "auto";
  const localSha = readLocalScriptSha(io.scriptPath);

  const candidate = await resolveUpdateCandidate(io, parsed, source, checkOnly);
  if (localSha && candidate.sha256 === localSha) {
    return buildUpdateReport("up_to_date", candidate, localSha, io.scriptPath);
  }
  if (checkOnly) {
    return buildUpdateReport("update_available", candidate, localSha, io.scriptPath);
  }
  const bytes = assertInstallAllowed(io.scriptPath, force, candidate.bytes);
  atomicWriteExecutable(io.scriptPath, bytes);
  writeUpdateCache(getUpdateCachePath(io.env), io.now(), parsed.global.url);
  return buildUpdateReport("updated", candidate, localSha, io.scriptPath);
}
