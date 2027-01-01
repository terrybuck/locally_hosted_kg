import fs from "node:fs";
import path from "node:path";
import { fetchGraphBackup, fetchHealth, isAuthError, type ClientCallOpts } from "./client.js";
import { pruneWorkspaceRegistry, readWorkspaceRegistry, resolveRegistryPath } from "./registry.js";
import {
  KgCliError,
  type CliIo,
  type HealthInfo,
  type ParsedInvocation,
  type ResolvedWorkspace,
  type WatchPassResult,
  type WatchWorkspaceResult,
} from "./types.js";
import {
  classifySyncState,
  readLocalBackupEvents,
  readWorkspaceAtKgDir,
  splitNonEmptyLines,
  writeWorkspaceBackupFiles,
} from "./workspace.js";

const DEFAULT_WATCH_INTERVAL_MS = 5000;
const MIN_WATCH_INTERVAL_MS = 1000;

function parseHealthGraphSeq(entry: unknown): [string, number] | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.graph !== "string") return undefined;
  const seq = typeof rec.log_events === "number" ? rec.log_events : rec.event_count;
  return typeof seq === "number" ? [rec.graph, seq] : undefined;
}

export function extractServerGraphSeqs(health: HealthInfo): Map<string, number> {
  const out = new Map<string, number>();
  if (!Array.isArray(health.graphs)) return out;
  for (const entry of health.graphs) {
    const pair = parseHealthGraphSeq(entry);
    if (pair) out.set(pair[0], pair[1]);
  }
  return out;
}

function isLocallyUpToDate(
  workspace: ResolvedWorkspace,
  localCount: number,
  serverSeq: number | undefined,
): boolean {
  const snapshotPath = path.join(workspace.backupDir, "snapshot.json");
  return serverSeq !== undefined && serverSeq === localCount && fs.existsSync(snapshotPath);
}

function writeAndClassifyWatchResult(
  kgDir: string,
  workspace: ResolvedWorkspace,
  localExists: boolean,
  state: "in_sync" | "server_ahead",
  backup: Awaited<ReturnType<typeof fetchGraphBackup>>,
): WatchWorkspaceResult {
  const snapshotExisted = fs.existsSync(path.join(workspace.backupDir, "snapshot.json"));
  writeWorkspaceBackupFiles(workspace, backup);
  const unchanged = state === "in_sync" && localExists && snapshotExisted;
  return {
    kg_dir: kgDir,
    graph: workspace.config.graph,
    status: unchanged ? "in_sync" : "synced",
    last_seq: backup.last_seq,
  };
}

function sameOrigin(urlA: string, urlB: string): boolean {
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

function scopeWatchClientOpts(targetUrl: string, baseUrl: string, opts: ClientCallOpts): ClientCallOpts {
  if (sameOrigin(targetUrl, baseUrl)) return opts;
  return { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs };
}

async function pullAndWriteWatchedBackup(
  kgDir: string,
  workspace: ResolvedWorkspace,
  baseUrl: string,
  opts: ClientCallOpts,
): Promise<WatchWorkspaceResult> {
  const activeGraph = workspace.config.graph;
  const local = readLocalBackupEvents(workspace);
  const targetUrl = workspace.config.url ?? baseUrl;
  const scopedOpts = scopeWatchClientOpts(targetUrl, baseUrl, opts);
  const backup = await fetchGraphBackup(targetUrl, activeGraph, scopedOpts);
  const state = classifySyncState(local.lines, splitNonEmptyLines(backup.events_jsonl));
  if (state === "local_ahead" || state === "diverged") {
    return {
      kg_dir: kgDir,
      graph: activeGraph,
      status: "skipped_conflict",
      last_seq: backup.last_seq,
      message: `Local .kg/ is ${state}; run 'kg sync' to reconcile`,
    };
  }
  return writeAndClassifyWatchResult(kgDir, workspace, local.exists, state, backup);
}

async function syncWorkspaceFromServer(
  kgDir: string,
  graph: string,
  serverSeq: number | undefined,
  baseUrl: string,
  opts: ClientCallOpts,
): Promise<WatchWorkspaceResult> {
  const workspace = readWorkspaceAtKgDir(kgDir);
  if (!workspace) {
    return { kg_dir: kgDir, graph, status: "skipped_missing" };
  }
  const activeGraph = workspace.config.graph;
  if (workspace.config.auto_backup === false) {
    return { kg_dir: kgDir, graph: activeGraph, status: "skipped_disabled" };
  }
  const local = readLocalBackupEvents(workspace);
  if (isLocallyUpToDate(workspace, local.lines.length, serverSeq)) {
    return { kg_dir: kgDir, graph: activeGraph, status: "in_sync", last_seq: serverSeq };
  }
  return pullAndWriteWatchedBackup(kgDir, workspace, baseUrl, opts);
}

async function syncWorkspaceSafe(
  kgDir: string,
  graph: string,
  serverSeqs: Map<string, number>,
  baseUrl: string,
  opts: ClientCallOpts,
): Promise<WatchWorkspaceResult> {
  try {
    return await syncWorkspaceFromServer(kgDir, graph, serverSeqs.get(graph), baseUrl, opts);
  } catch (err) {
    if (isAuthError(err)) throw err;
    return {
      kg_dir: kgDir,
      graph,
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function summarizeWatchResults(results: WatchWorkspaceResult[]): WatchPassResult {
  let synced = 0;
  let skipped = 0;
  let errors = 0;
  for (const r of results) {
    if (r.status === "synced") synced++;
    else if (r.status === "error") errors++;
    else if (r.status.startsWith("skipped_")) skipped++;
  }
  return { checked: results.length, synced, skipped, errors, workspaces: results };
}

export async function syncRegisteredWorkspacesOnce(
  io: CliIo,
  parsed: ParsedInvocation,
  opts: ClientCallOpts,
): Promise<WatchPassResult> {
  const registryPath = resolveRegistryPath(io.env);
  const entries = readWorkspaceRegistry(registryPath);
  if (entries.length === 0) {
    return { checked: 0, synced: 0, skipped: 0, errors: 0, workspaces: [] };
  }
  const health = await fetchHealth(parsed.global.url, opts);
  if (health.auth_required && !Array.isArray(health.graphs)) {
    throw new KgCliError("AUTH_ERROR", "KG server requires Bearer authentication for kg watch", {
      exitCode: 1,
      hint: "Set KG_TOKEN matching the server's KG_API_TOKEN.",
    });
  }
  const serverSeqs = extractServerGraphSeqs(health);
  const results: WatchWorkspaceResult[] = [];
  for (const entry of entries) {
    results.push(await syncWorkspaceSafe(entry.kg_dir, entry.graph, serverSeqs, parsed.global.url, opts));
  }
  return summarizeWatchResults(results);
}

export function runWorkspacesCommand(io: CliIo, parsed: ParsedInvocation): Record<string, unknown> {
  if (parsed.flags.prune === true) {
    const pruned = pruneWorkspaceRegistry(io.env);
    return {
      registry_path: pruned.registryPath,
      count: pruned.entries.length,
      removed: pruned.removed,
      workspaces: pruned.entries,
    };
  }
  const registryPath = resolveRegistryPath(io.env);
  const entries = readWorkspaceRegistry(registryPath);
  const enriched = entries.map((e) => ({
    ...e,
    exists: fs.existsSync(path.join(e.kg_dir, "config.json")),
  }));
  return { registry_path: registryPath, count: enriched.length, workspaces: enriched };
}

export function parseWatchInterval(raw: unknown): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < MIN_WATCH_INTERVAL_MS) {
    return DEFAULT_WATCH_INTERVAL_MS;
  }
  return Math.floor(num);
}

async function runWatchTick(
  io: CliIo,
  parsed: ParsedInvocation,
  opts: ClientCallOpts,
): Promise<WatchPassResult> {
  const pass = await syncRegisteredWorkspacesOnce(io, parsed, opts);
  if (pass.synced > 0 || pass.errors > 0) {
    io.stderr(`[kg watch] synced=${pass.synced} skipped=${pass.skipped} errors=${pass.errors}\n`);
  }
  return pass;
}

function shouldContinueWatch(stopped: boolean, ticks: number, maxTicks: number): boolean {
  return !stopped && (maxTicks <= 0 || ticks < maxTicks);
}

async function runWatchLoop(
  io: CliIo,
  parsed: ParsedInvocation,
  opts: ClientCallOpts,
  intervalMs: number,
  maxTicks: number,
): Promise<void> {
  const wait = io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let ticks = 0;
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    while (shouldContinueWatch(stopped, ticks, maxTicks)) {
      await wait(intervalMs);
      if (stopped) break;
      await runWatchTick(io, parsed, opts);
      ticks++;
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export async function runWatchCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  const first = await syncRegisteredWorkspacesOnce(io, parsed, opts);
  if (parsed.flags.once === true) {
    return { mode: "once", ...first };
  }
  await runWatchLoop(
    io,
    parsed,
    opts,
    parseWatchInterval(parsed.flags.interval),
    Number(parsed.flags["max-ticks"] ?? 0),
  );
  return { mode: "stopped", ...first };
}
