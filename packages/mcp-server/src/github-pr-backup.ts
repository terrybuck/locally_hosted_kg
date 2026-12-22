import { GraphNameSchema } from "@repo-graphs/core";
import type { GraphBackupPayload } from "./graph-sync.js";

const DEFAULT_GITHUB_API_URL = "https://api.github.com";
const DEFAULT_BRANCH_PREFIX = "kg-backup/";
const DEFAULT_KG_PATH = ".kg";
const USER_AGENT = "repo-graphs-kg-backup";

export interface RepoBackupMapping {
  graph: string;
  owner: string;
  repo: string;
  kgPath: string;
}

export interface PrBackupConfig {
  kgUrl: string;
  kgToken?: string;
  githubToken: string;
  githubApiUrl: string;
  branchPrefix: string;
  mappings: RepoBackupMapping[];
}

export interface PrBackupItemResult {
  graph: string;
  repo: string;
  branch: string;
  status: "pr_created" | "pr_updated" | "up_to_date" | "skipped_conflict" | "error";
  last_seq?: number;
  pr_number?: number;
  pr_url?: string;
  message?: string;
}

export interface PrBackupPassSummary {
  ran_at: string;
  total: number;
  created: number;
  updated: number;
  up_to_date: number;
  conflicts: number;
  errors: number;
  results: PrBackupItemResult[];
}

export interface PrBackupDeps {
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

interface GitHubPr {
  number: number;
  html_url: string;
  head: { sha: string; ref: string };
}

function normalizeKgPath(raw: string | undefined): string {
  const cleaned = (raw ?? DEFAULT_KG_PATH).trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.includes("..")) {
    throw new Error(`Invalid backup path '${raw ?? ""}' in KG_BACKUP_REPOS`);
  }
  return cleaned;
}

function parseRepoSlug(repoSlug: string): { owner: string; repo: string } {
  const parts = repoSlug.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`Invalid repo '${repoSlug}' in KG_BACKUP_REPOS: expected owner/repo`);
  }
  return { owner: parts[0], repo: parts[1] };
}

function splitTargetSpec(target: string): { repoSlug: string; kgPath: string } {
  const colonIdx = target.indexOf(":");
  if (colonIdx === -1) {
    return { repoSlug: target, kgPath: DEFAULT_KG_PATH };
  }
  return {
    repoSlug: target.slice(0, colonIdx).trim(),
    kgPath: normalizeKgPath(target.slice(colonIdx + 1)),
  };
}

function parseSingleMapping(entry: string): RepoBackupMapping {
  const eqIdx = entry.indexOf("=");
  if (eqIdx <= 0 || eqIdx === entry.length - 1) {
    throw new Error(`Invalid KG_BACKUP_REPOS entry '${entry}': expected graph=owner/repo[:kg_path]`);
  }
  const graph = entry.slice(0, eqIdx).trim();
  GraphNameSchema.parse(graph);
  const { repoSlug, kgPath } = splitTargetSpec(entry.slice(eqIdx + 1).trim());
  const { owner, repo } = parseRepoSlug(repoSlug);
  return { graph, owner, repo, kgPath };
}

export function parseRepoBackupMappings(raw: string | undefined): RepoBackupMapping[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  return raw
    .split(/[,\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map(parseSingleMapping);
}

function envStr(env: Record<string, string | undefined>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

export function resolvePrBackupConfig(env: Record<string, string | undefined>): PrBackupConfig {
  const githubToken = envStr(env, "KG_BACKUP_GITHUB_TOKEN", "GITHUB_TOKEN");
  if (!githubToken) {
    throw new Error("KG_BACKUP_GITHUB_TOKEN (or GITHUB_TOKEN) is required for PR backups");
  }
  const mappings = parseRepoBackupMappings(env.KG_BACKUP_REPOS);
  if (mappings.length === 0) {
    throw new Error("KG_BACKUP_REPOS must define at least one graph=owner/repo mapping");
  }
  const kgUrl = (envStr(env, "KG_URL") ?? "http://kg-mcp:8787").replace(/\/+$/, "");
  const kgToken = envStr(env, "KG_TOKEN", "KG_API_TOKEN");
  const githubApiUrl = (envStr(env, "KG_BACKUP_GITHUB_API_URL") ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");
  const branchPrefix = envStr(env, "KG_BACKUP_BRANCH_PREFIX") ?? DEFAULT_BRANCH_PREFIX;
  return { kgUrl, kgToken, githubToken, githubApiUrl, branchPrefix, mappings };
}

function splitEventLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function hasPrefixMismatch(remoteLines: string[], serverLines: string[]): boolean {
  if (remoteLines.length > serverLines.length) {
    return true;
  }
  for (let i = 0; i < remoteLines.length; i++) {
    if (remoteLines[i] !== serverLines[i]) {
      return true;
    }
  }
  return false;
}

export function classifyRemoteEvents(
  remoteEvents: string | null,
  serverEvents: string,
  remoteSnapSeq: number | null,
  serverSeq: number,
): "up_to_date" | "server_ahead" | "conflict" {
  if (remoteEvents === null) {
    return "server_ahead";
  }
  const serverLines = splitEventLines(serverEvents);
  const remoteLines = splitEventLines(remoteEvents);
  if (hasPrefixMismatch(remoteLines, serverLines)) {
    return "conflict";
  }
  return remoteLines.length === serverLines.length && remoteSnapSeq === serverSeq
    ? "up_to_date"
    : "server_ahead";
}

function parseSnapshotSeq(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { last_seq?: unknown };
    return typeof parsed.last_seq === "number" ? parsed.last_seq : null;
  } catch {
    return null;
  }
}

async function fetchKgBackup(
  cfg: PrBackupConfig,
  graph: string,
  fetchImpl: typeof fetch,
): Promise<GraphBackupPayload> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (cfg.kgToken) {
    headers.Authorization = `Bearer ${cfg.kgToken}`;
  }
  const url = `${cfg.kgUrl}/graphs/${encodeURIComponent(graph)}/backup`;
  const res = await fetchImpl(url, { method: "GET", headers });
  if (!res.ok) {
    throw new Error(`KG backup fetch failed (${res.status}) for graph '${graph}'`);
  }
  return (await res.json()) as GraphBackupPayload;
}

async function ghRequest<T>(
  cfg: PrBackupConfig,
  method: string,
  apiPath: string,
  fetchImpl: typeof fetch,
  body?: unknown,
): Promise<{ status: number; data: T | null }> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${cfg.githubToken}`,
    "User-Agent": USER_AGENT,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetchImpl(`${cfg.githubApiUrl}${apiPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 404) {
    return { status: 404, data: null };
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub API ${method} ${apiPath} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return { status: res.status, data: text ? (JSON.parse(text) as T) : null };
}

function decodeBase64Utf8(content: string): string {
  return Buffer.from(content.replace(/\s+/g, ""), "base64").toString("utf8");
}

async function readBlobContent(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  sha: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  if (!sha) return null;
  const blob = await ghRequest<{ content?: string }>(
    cfg,
    "GET",
    `/repos/${mapping.owner}/${mapping.repo}/git/blobs/${sha}`,
    fetchImpl,
  );
  return blob.data?.content ? decodeBase64Utf8(blob.data.content) : null;
}

async function readRemoteFile(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  filePath: string,
  ref: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const apiPath = `/repos/${mapping.owner}/${mapping.repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;
  const res = await ghRequest<{ content?: string; sha?: string }>(cfg, "GET", apiPath, fetchImpl);
  if (res.status === 404 || !res.data) {
    return null;
  }
  if (res.data.content) {
    return decodeBase64Utf8(res.data.content);
  }
  return readBlobContent(cfg, mapping, res.data.sha, fetchImpl);
}

async function createBlob(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  content: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const res = await ghRequest<{ sha: string }>(
    cfg,
    "POST",
    `/repos/${mapping.owner}/${mapping.repo}/git/blobs`,
    fetchImpl,
    { content, encoding: "utf-8" },
  );
  return res.data!.sha;
}

async function commitBackupToBranch(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  baseBranch: string,
  targetBranch: string,
  backup: GraphBackupPayload,
  fetchImpl: typeof fetch,
): Promise<string> {
  const baseRef = await ghRequest<{ object: { sha: string } }>(
    cfg,
    "GET",
    `/repos/${mapping.owner}/${mapping.repo}/git/ref/heads/${encodeURIComponent(baseBranch)}`,
    fetchImpl,
  );
  const baseCommitSha = baseRef.data!.object.sha;
  const baseCommit = await ghRequest<{ tree: { sha: string } }>(
    cfg,
    "GET",
    `/repos/${mapping.owner}/${mapping.repo}/git/commits/${baseCommitSha}`,
    fetchImpl,
  );

  const snapshotText = JSON.stringify(backup.snapshot, null, 2) + "\n";
  const eventsBlobSha = await createBlob(cfg, mapping, backup.events_jsonl, fetchImpl);
  const snapshotBlobSha = await createBlob(cfg, mapping, snapshotText, fetchImpl);

  const tree = await ghRequest<{ sha: string }>(
    cfg,
    "POST",
    `/repos/${mapping.owner}/${mapping.repo}/git/trees`,
    fetchImpl,
    {
      base_tree: baseCommit.data!.tree.sha,
      tree: [
        { path: `${mapping.kgPath}/events.jsonl`, mode: "100644", type: "blob", sha: eventsBlobSha },
        { path: `${mapping.kgPath}/snapshot.json`, mode: "100644", type: "blob", sha: snapshotBlobSha },
      ],
    },
  );

  const commit = await ghRequest<{ sha: string }>(
    cfg,
    "POST",
    `/repos/${mapping.owner}/${mapping.repo}/git/commits`,
    fetchImpl,
    {
      message: `chore(kg): backup ${backup.graph} (seq ${backup.last_seq})`,
      tree: tree.data!.sha,
      parents: [baseCommitSha],
    },
  );
  const commitSha = commit.data!.sha;

  const existingRef = await ghRequest<{ object: { sha: string } }>(
    cfg,
    "GET",
    `/repos/${mapping.owner}/${mapping.repo}/git/ref/heads/${encodeURIComponent(targetBranch)}`,
    fetchImpl,
  );
  if (existingRef.status === 404) {
    await ghRequest(cfg, "POST", `/repos/${mapping.owner}/${mapping.repo}/git/refs`, fetchImpl, {
      ref: `refs/heads/${targetBranch}`,
      sha: commitSha,
    });
  } else {
    await ghRequest(
      cfg,
      "PATCH",
      `/repos/${mapping.owner}/${mapping.repo}/git/refs/heads/${encodeURIComponent(targetBranch)}`,
      fetchImpl,
      { sha: commitSha, force: true },
    );
  }
  return commitSha;
}

function formatPrBody(backup: GraphBackupPayload, kgPath: string): string {
  return [
    `Automated Knowledge Graph backup for \`${backup.graph}\`.`,
    "",
    `- **Last event sequence:** \`${backup.last_seq}\``,
    `- **Nodes / Edges:** ${backup.snapshot.counts.nodes} nodes, ${backup.snapshot.counts.edges} edges`,
    `- **Events SHA-256:** \`${backup.events_sha256}\``,
    `- **Updated files:** \`${kgPath}/events.jsonl\`, \`${kgPath}/snapshot.json\``,
    "",
    "This PR is automatically updated whenever new events are recorded in the local KG.",
  ].join("\n");
}

async function openOrUpdatePr(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  baseBranch: string,
  targetBranch: string,
  backup: GraphBackupPayload,
  existingPr: GitHubPr | undefined,
  fetchImpl: typeof fetch,
): Promise<PrBackupItemResult> {
  const title = `chore(kg): backup ${backup.graph} (seq ${backup.last_seq})`;
  const body = formatPrBody(backup, mapping.kgPath);
  const repoFull = `${mapping.owner}/${mapping.repo}`;

  if (existingPr) {
    const updated = await ghRequest<GitHubPr>(
      cfg,
      "PATCH",
      `/repos/${repoFull}/pulls/${existingPr.number}`,
      fetchImpl,
      { title, body },
    );
    return {
      graph: backup.graph,
      repo: repoFull,
      branch: targetBranch,
      status: "pr_updated",
      last_seq: backup.last_seq,
      pr_number: updated.data!.number,
      pr_url: updated.data!.html_url,
    };
  }

  const created = await ghRequest<GitHubPr>(cfg, "POST", `/repos/${repoFull}/pulls`, fetchImpl, {
    title,
    head: targetBranch,
    base: baseBranch,
    body,
  });
  return {
    graph: backup.graph,
    repo: repoFull,
    branch: targetBranch,
    status: "pr_created",
    last_seq: backup.last_seq,
    pr_number: created.data!.number,
    pr_url: created.data!.html_url,
  };
}

async function fetchRepoDefaultBranch(
  cfg: PrBackupConfig,
  repoFull: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const repoInfo = await ghRequest<{ default_branch: string }>(cfg, "GET", `/repos/${repoFull}`, fetchImpl);
  if (!repoInfo.data) {
    throw new Error(`Repository '${repoFull}' not found or inaccessible`);
  }
  return repoInfo.data.default_branch;
}

async function findOpenBackupPr(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  branch: string,
  fetchImpl: typeof fetch,
): Promise<GitHubPr | undefined> {
  const head = encodeURIComponent(`${mapping.owner}:${branch}`);
  const openPrs = await ghRequest<GitHubPr[]>(
    cfg,
    "GET",
    `/repos/${mapping.owner}/${mapping.repo}/pulls?state=open&head=${head}`,
    fetchImpl,
  );
  return openPrs.data?.[0];
}

function buildUpToDateResult(
  mapping: RepoBackupMapping,
  branch: string,
  lastSeq: number,
  existingPr: GitHubPr | undefined,
): PrBackupItemResult {
  const base: PrBackupItemResult = {
    graph: mapping.graph,
    repo: `${mapping.owner}/${mapping.repo}`,
    branch,
    status: "up_to_date",
    last_seq: lastSeq,
  };
  if (existingPr) {
    base.pr_number = existingPr.number;
    base.pr_url = existingPr.html_url;
  }
  return base;
}

async function performRepoPrSync(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  branch: string,
  fetchImpl: typeof fetch,
): Promise<PrBackupItemResult> {
  const repoFull = `${mapping.owner}/${mapping.repo}`;
  const backup = await fetchKgBackup(cfg, mapping.graph, fetchImpl);
  const baseBranch = await fetchRepoDefaultBranch(cfg, repoFull, fetchImpl);
  const existingPr = await findOpenBackupPr(cfg, mapping, branch, fetchImpl);
  const compareRef = existingPr ? branch : baseBranch;

  const remoteEvents = await readRemoteFile(cfg, mapping, `${mapping.kgPath}/events.jsonl`, compareRef, fetchImpl);
  const remoteSnap = await readRemoteFile(cfg, mapping, `${mapping.kgPath}/snapshot.json`, compareRef, fetchImpl);
  const state = classifyRemoteEvents(remoteEvents, backup.events_jsonl, parseSnapshotSeq(remoteSnap), backup.last_seq);

  if (state === "up_to_date") {
    return buildUpToDateResult(mapping, branch, backup.last_seq, existingPr);
  }
  if (state === "conflict") {
    return {
      graph: mapping.graph,
      repo: repoFull,
      branch,
      status: "skipped_conflict",
      last_seq: backup.last_seq,
      message: `Remote ${compareRef} has newer or diverged ${mapping.kgPath}/events.jsonl; skipping PR update`,
    };
  }
  await commitBackupToBranch(cfg, mapping, baseBranch, branch, backup, fetchImpl);
  return openOrUpdatePr(cfg, mapping, baseBranch, branch, backup, existingPr, fetchImpl);
}

async function syncSingleRepoPr(
  cfg: PrBackupConfig,
  mapping: RepoBackupMapping,
  fetchImpl: typeof fetch,
): Promise<PrBackupItemResult> {
  const repoFull = `${mapping.owner}/${mapping.repo}`;
  const branch = `${cfg.branchPrefix}${mapping.graph}`;
  try {
    return await performRepoPrSync(cfg, mapping, branch, fetchImpl);
  } catch (err) {
    return {
      graph: mapping.graph,
      repo: repoFull,
      branch,
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function summarizePrPass(ranAt: string, results: PrBackupItemResult[]): PrBackupPassSummary {
  const counts = { created: 0, updated: 0, up_to_date: 0, conflicts: 0, errors: 0 };
  for (const r of results) {
    if (r.status === "pr_created") counts.created++;
    else if (r.status === "pr_updated") counts.updated++;
    else if (r.status === "up_to_date") counts.up_to_date++;
    else if (r.status === "skipped_conflict") counts.conflicts++;
    else counts.errors++;
  }
  return { ran_at: ranAt, total: results.length, ...counts, results };
}

export async function runPrBackupPass(
  cfg: PrBackupConfig,
  deps?: PrBackupDeps,
): Promise<PrBackupPassSummary> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const now = deps?.now ?? (() => new Date());
  const results: PrBackupItemResult[] = [];
  for (const mapping of cfg.mappings) {
    results.push(await syncSingleRepoPr(cfg, mapping, fetchImpl));
  }
  return summarizePrPass(now().toISOString(), results);
}
