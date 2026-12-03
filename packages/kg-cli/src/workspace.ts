import fs from "node:fs";
import path from "node:path";
import {
  fetchGraphBackup,
  postGraphRestore,
  type ClientCallOpts,
} from "./client.js";
import { COMMAND_SPECS } from "./commands.js";
import { registerWorkspaceEntry } from "./registry.js";
import {
  KgCliError,
  type CliIo,
  type GraphBackupData,
  type McpToolInfo,
  type ParsedInvocation,
  type ResolvedWorkspace,
  type WorkspaceConfig,
} from "./types.js";
import { sha256Hex } from "./updater.js";

const WRITE_TOOL_NAMES = new Set(
  COMMAND_SPECS.filter((s) => s.category === "write").map((s) => s.tool),
);

const VALID_GRAPH_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function sanitizeGraphName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned || "default";
}

function validateGraphName(graph: string): string {
  if (VALID_GRAPH_RE.test(graph)) return graph;
  throw new KgCliError(
    "VALIDATION_ERROR",
    `Invalid graph name "${graph}" (use 1-64 alphanumeric, underscore, or hyphen characters)`,
    { exitCode: 2 },
  );
}

function writeAtomicTextFile(targetPath: string, content: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function resolveBackupDir(rootDir: string, kgDir: string, backupDir?: string): string {
  if (!backupDir || backupDir === ".") return kgDir;
  return path.isAbsolute(backupDir) ? backupDir : path.resolve(rootDir, backupDir);
}

function buildResolvedWorkspace(kgDir: string, config: WorkspaceConfig): ResolvedWorkspace {
  const rootDir = path.basename(kgDir) === ".kg" ? path.dirname(kgDir) : kgDir;
  return {
    rootDir,
    kgDir,
    backupDir: resolveBackupDir(rootDir, kgDir, config.backup_dir),
    configPath: path.join(kgDir, "config.json"),
    config,
  };
}

function parseConfigObject(configPath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {
    throw new KgCliError("VALIDATION_ERROR", `Invalid JSON in ${configPath}`, { exitCode: 2 });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new KgCliError("VALIDATION_ERROR", `${configPath} must be a JSON object`, { exitCode: 2 });
  }
  return parsed as Record<string, unknown>;
}

function buildConfigFromRecord(rec: Record<string, unknown>, configPath: string): WorkspaceConfig {
  if (typeof rec.graph !== "string" || !VALID_GRAPH_RE.test(rec.graph)) {
    throw new KgCliError("VALIDATION_ERROR", `${configPath} requires a valid string "graph" field`, {
      exitCode: 2,
    });
  }
  const config: WorkspaceConfig = { graph: rec.graph };
  if (typeof rec.backup_dir === "string") config.backup_dir = rec.backup_dir;
  if (typeof rec.auto_backup === "boolean") config.auto_backup = rec.auto_backup;
  if (typeof rec.url === "string") config.url = rec.url.replace(/\/+$/, "");
  return config;
}

export function readWorkspaceAtKgDir(kgDir: string): ResolvedWorkspace | undefined {
  const configPath = path.join(kgDir, "config.json");
  if (!fs.existsSync(configPath)) return undefined;
  const rec = parseConfigObject(configPath);
  return buildResolvedWorkspace(kgDir, buildConfigFromRecord(rec, configPath));
}

function resolveTargetKgDir(cwd: string, explicitDir?: string): string {
  const base = explicitDir ? path.resolve(cwd, explicitDir) : path.resolve(cwd);
  if (fs.existsSync(path.join(base, "config.json")) || path.basename(base) === ".kg") {
    return base;
  }
  return path.join(base, ".kg");
}

export function discoverWorkspace(cwd: string, explicitDir?: string): ResolvedWorkspace | undefined {
  if (explicitDir) {
    const abs = path.resolve(cwd, explicitDir);
    return readWorkspaceAtKgDir(abs) ?? readWorkspaceAtKgDir(path.join(abs, ".kg"));
  }
  let current = path.resolve(cwd);
  while (true) {
    const found = readWorkspaceAtKgDir(path.join(current, ".kg"));
    if (found) return found;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function applyWorkspaceDefaults(
  parsed: ParsedInvocation,
  workspace?: ResolvedWorkspace,
): void {
  if (!workspace) return;
  if (!parsed.global.graph) {
    parsed.global.graph = workspace.config.graph;
  }
  if (!parsed.global.urlExplicit && workspace.config.url) {
    parsed.global.url = workspace.config.url;
    parsed.global.urlSource = "workspace";
  }
}

export function writeWorkspaceBackupFiles(
  workspace: ResolvedWorkspace,
  backup: GraphBackupData,
): { events_path: string; snapshot_path: string } {
  const eventsPath = path.join(workspace.backupDir, "events.jsonl");
  const snapshotPath = path.join(workspace.backupDir, "snapshot.json");
  writeAtomicTextFile(eventsPath, backup.events_jsonl);
  writeAtomicTextFile(snapshotPath, `${JSON.stringify(backup.snapshot, null, 2)}\n`);
  return { events_path: eventsPath, snapshot_path: snapshotPath };
}

export function splitNonEmptyLines(raw: string): string[] {
  return raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
}

export function readLocalBackupEvents(workspace: ResolvedWorkspace): {
  exists: boolean;
  path: string;
  text: string;
  lines: string[];
  sha256: string;
} {
  const eventsPath = path.join(workspace.backupDir, "events.jsonl");
  if (!fs.existsSync(eventsPath)) {
    return { exists: false, path: eventsPath, text: "", lines: [], sha256: sha256Hex("") };
  }
  const text = fs.readFileSync(eventsPath, "utf8");
  return {
    exists: true,
    path: eventsPath,
    text,
    lines: splitNonEmptyLines(text),
    sha256: sha256Hex(text),
  };
}

function canonicalEventLine(line: string): string {
  try {
    return JSON.stringify(JSON.parse(line));
  } catch {
    return line.trim();
  }
}

export function classifySyncState(
  localLines: string[],
  serverLines: string[],
): "in_sync" | "server_ahead" | "local_ahead" | "diverged" {
  const shared = Math.min(localLines.length, serverLines.length);
  for (let i = 0; i < shared; i++) {
    if (canonicalEventLine(localLines[i]) !== canonicalEventLine(serverLines[i])) return "diverged";
  }
  if (localLines.length === serverLines.length) return "in_sync";
  return serverLines.length > localLines.length ? "server_ahead" : "local_ahead";
}

function registerIfConfigured(io: CliIo, workspace: ResolvedWorkspace): void {
  if (fs.existsSync(workspace.configPath)) {
    registerWorkspaceEntry(io.env, workspace.kgDir, workspace.config.graph);
  }
}

function resolveWorkspaceOrThrow(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace?: ResolvedWorkspace,
): ResolvedWorkspace {
  if (workspace) return workspace;
  if (parsed.global.graph) {
    const kgDir = resolveTargetKgDir(io.cwd, parsed.global.dir);
    return buildResolvedWorkspace(kgDir, { graph: validateGraphName(parsed.global.graph) });
  }
  throw new KgCliError("USAGE_ERROR", "No .kg/config.json workspace found in this folder or parent folders", {
    exitCode: 2,
    hint: "Run `kg init [graph_name]` in your repo or local folder, or pass `--dir <path> --graph <name>`.",
  });
}

function resolveInitGraphName(
  parsed: ParsedInvocation,
  kgDir: string,
  existing?: WorkspaceConfig,
): string {
  const rootDir = path.basename(kgDir) === ".kg" ? path.dirname(kgDir) : kgDir;
  const candidate =
    parsed.positionals[0] ??
    parsed.global.graph ??
    existing?.graph ??
    sanitizeGraphName(path.basename(rootDir));
  return validateGraphName(candidate);
}

function readExistingConfigSafe(kgDir: string): WorkspaceConfig | undefined {
  try {
    return readWorkspaceAtKgDir(kgDir)?.config;
  } catch {
    return undefined;
  }
}

function resolveInitAutoBackup(parsed: ParsedInvocation, existing?: WorkspaceConfig): boolean {
  if (typeof parsed.flags["auto-backup"] === "boolean") {
    return parsed.flags["auto-backup"];
  }
  return existing?.auto_backup ?? true;
}

function buildInitConfig(
  parsed: ParsedInvocation,
  kgDir: string,
  existing?: WorkspaceConfig,
): WorkspaceConfig {
  const config: WorkspaceConfig = {
    graph: resolveInitGraphName(parsed, kgDir, existing),
    auto_backup: resolveInitAutoBackup(parsed, existing),
  };
  const backupDir =
    typeof parsed.flags["backup-dir"] === "string"
      ? parsed.flags["backup-dir"]
      : existing?.backup_dir;
  if (backupDir) config.backup_dir = backupDir;
  const url = parsed.global.urlExplicit ? parsed.global.url : existing?.url;
  if (url) config.url = url;
  return config;
}

async function syncAfterInit(
  workspace: ResolvedWorkspace,
  baseUrl: string,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  const local = readLocalBackupEvents(workspace);
  const backup = await fetchGraphBackup(baseUrl, workspace.config.graph, opts);
  const state = classifySyncState(local.lines, splitNonEmptyLines(backup.events_jsonl));
  if (state === "in_sync" || state === "server_ahead") {
    const paths = writeWorkspaceBackupFiles(workspace, backup);
    return {
      sync_action: state === "in_sync" && local.exists ? "in_sync" : "backed_up",
      last_seq: backup.last_seq,
      ...paths,
    };
  }
  if (state === "local_ahead") {
    const restored = await postGraphRestore(baseUrl, workspace.config.graph, local.text, false, opts);
    const fresh = await fetchGraphBackup(baseUrl, workspace.config.graph, opts);
    const paths = writeWorkspaceBackupFiles(workspace, fresh);
    return { sync_action: restored.status, last_seq: fresh.last_seq, ...paths };
  }
  throw new KgCliError(
    "SYNC_CONFLICT",
    `Local .kg/events.jsonl diverged from server for graph '${workspace.config.graph}'`,
    {
      exitCode: 1,
      hint: "Run `kg backup` to pull server state, or use the human-only host CLI (`npm run restore -- <graph> <path> --force`) to adopt local history.",
    },
  );
}

export async function runInitCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  const kgDir = resolveTargetKgDir(io.cwd, parsed.global.dir);
  const existing = readExistingConfigSafe(kgDir);
  const config = buildInitConfig(parsed, kgDir, existing);
  const workspace = buildResolvedWorkspace(kgDir, config);
  writeAtomicTextFile(workspace.configPath, `${JSON.stringify(config, null, 2)}\n`);
  registerWorkspaceEntry(io.env, workspace.kgDir, config.graph);

  const skipSync = parsed.flags.sync === false || parsed.flags["no-sync"] === true;
  if (skipSync) {
    return {
      status: "initialized",
      graph: config.graph,
      root_dir: workspace.rootDir,
      kg_dir: workspace.kgDir,
      backup_dir: workspace.backupDir,
      config_path: workspace.configPath,
      sync_action: "skipped",
    };
  }
  const syncInfo = await syncAfterInit(workspace, parsed.global.url, opts);
  return {
    status: "initialized",
    graph: config.graph,
    root_dir: workspace.rootDir,
    kg_dir: workspace.kgDir,
    backup_dir: workspace.backupDir,
    config_path: workspace.configPath,
    ...syncInfo,
  };
}

export async function runBackupCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace: ResolvedWorkspace | undefined,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  const resolved = resolveWorkspaceOrThrow(io, parsed, workspace);
  const graph = validateGraphName(parsed.global.graph ?? resolved.config.graph);
  const backup = await fetchGraphBackup(parsed.global.url, graph, opts);
  const paths = writeWorkspaceBackupFiles(resolved, backup);
  registerIfConfigured(io, resolved);
  return {
    status: "backed_up",
    graph,
    last_seq: backup.last_seq,
    events_sha256: backup.events_sha256,
    backup_dir: resolved.backupDir,
    ...paths,
  };
}

export async function runRestoreCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace: ResolvedWorkspace | undefined,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  const resolved = resolveWorkspaceOrThrow(io, parsed, workspace);
  const graph = validateGraphName(parsed.global.graph ?? resolved.config.graph);
  const local = readLocalBackupEvents(resolved);
  if (!local.exists) {
    throw new KgCliError("VALIDATION_ERROR", `No backup events.jsonl found at ${local.path}`, {
      exitCode: 2,
      hint: "Run `kg backup` first to export events from the server into this folder.",
    });
  }
  const force = parsed.flags.force === true;
  const result = await postGraphRestore(parsed.global.url, graph, local.text, force, opts);
  registerIfConfigured(io, resolved);
  return { ...result, events_path: local.path };
}

async function finishSyncState(
  state: "in_sync" | "server_ahead" | "local_ahead" | "diverged",
  resolved: ResolvedWorkspace,
  graph: string,
  localText: string,
  backup: GraphBackupData,
  baseUrl: string,
  force: boolean,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  if (state === "in_sync") {
    const paths = writeWorkspaceBackupFiles(resolved, backup);
    return { status: "in_sync", graph, last_seq: backup.last_seq, ...paths };
  }
  if (state === "server_ahead") {
    const paths = writeWorkspaceBackupFiles(resolved, backup);
    return { status: "backed_up", graph, last_seq: backup.last_seq, ...paths };
  }
  if (state === "local_ahead" || force) {
    const restored = await postGraphRestore(baseUrl, graph, localText, force, opts);
    const fresh = await fetchGraphBackup(baseUrl, graph, opts);
    const paths = writeWorkspaceBackupFiles(resolved, fresh);
    return { ...restored, ...paths };
  }
  throw new KgCliError(
    "SYNC_CONFLICT",
    `Local .kg/events.jsonl diverged from server for graph '${graph}'`,
    {
      exitCode: 1,
      hint: "Run `kg backup` to adopt server state, or use the human-only host CLI (`npm run restore -- <graph> <path> --force`) to adopt local history.",
    },
  );
}

export async function runSyncCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace: ResolvedWorkspace | undefined,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  const resolved = resolveWorkspaceOrThrow(io, parsed, workspace);
  const graph = validateGraphName(parsed.global.graph ?? resolved.config.graph);
  const local = readLocalBackupEvents(resolved);
  const backup = await fetchGraphBackup(parsed.global.url, graph, opts);
  const state = classifySyncState(local.lines, splitNonEmptyLines(backup.events_jsonl));
  const out = await finishSyncState(
    state,
    resolved,
    graph,
    local.text,
    backup,
    parsed.global.url,
    parsed.flags.force === true,
    opts,
  );
  registerIfConfigured(io, resolved);
  return out;
}

export function isWriteToolName(toolName: string, toolInfo?: McpToolInfo): boolean {
  if (WRITE_TOOL_NAMES.has(toolName)) return true;
  const req = toolInfo?.inputSchema?.required;
  return Array.isArray(req) && req.includes("actor") && req.includes("rationale");
}

function shouldAutoBackup(
  parsed: ParsedInvocation,
  workspace: ResolvedWorkspace | undefined,
): workspace is ResolvedWorkspace {
  if (!workspace || parsed.global.noBackup || workspace.config.auto_backup === false) {
    return false;
  }
  const graph = parsed.global.graph ?? workspace.config.graph;
  return graph === workspace.config.graph;
}

export async function maybeAutoBackupWorkspace(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace: ResolvedWorkspace | undefined,
  opts: ClientCallOpts,
): Promise<void> {
  if (!shouldAutoBackup(parsed, workspace)) return;
  try {
    const backup = await fetchGraphBackup(parsed.global.url, workspace.config.graph, opts);
    writeWorkspaceBackupFiles(workspace, backup);
    registerIfConfigured(io, workspace);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`[kg] Warning: auto-backup to ${workspace.backupDir} failed: ${msg}\n`);
  }
}
