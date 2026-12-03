export type OutputFormat = "json" | "compact" | "summary";

export type CliErrorCode =
  | "USAGE_ERROR"
  | "VALIDATION_ERROR"
  | "SERVER_UNREACHABLE"
  | "AUTH_ERROR"
  | "GUARDRAIL_ERROR"
  | "TOOL_ERROR"
  | "UPDATE_ERROR"
  | "SYNC_CONFLICT"
  | "UNKNOWN_COMMAND";

export class KgCliError extends Error {
  readonly code: CliErrorCode;
  readonly exitCode: number;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(
    code: CliErrorCode,
    message: string,
    opts?: { exitCode?: number; hint?: string; details?: unknown },
  ) {
    super(message);
    this.name = "KgCliError";
    this.code = code;
    this.exitCode = opts?.exitCode ?? 1;
    this.hint = opts?.hint;
    this.details = opts?.details;
  }
}

export interface JsonSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: JsonSchemaProperty;
}

export interface JsonSchemaObject {
  type?: string;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: JsonSchemaObject;
}

export interface CommandSpec {
  name: string;
  aliases: string[];
  tool: string;
  category: "read" | "write";
  summary: string;
  positionals: string[];
  flagAliases?: Record<string, string>;
  example: string;
}

export type UrlSource = "flag" | "env" | "workspace" | "default";

export interface GlobalOpts {
  url: string;
  urlExplicit: boolean;
  urlSource: UrlSource;
  token?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  graph?: string;
  actor?: string;
  rationale?: string;
  dir?: string;
  format: OutputFormat;
  dryRun: boolean;
  noUpdate: boolean;
  noBackup: boolean;
  input?: string;
  stdin: boolean;
  fields?: string[];
  timeoutMs: number;
  help: boolean;
  version: boolean;
}

export interface ParsedInvocation {
  command?: string;
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
  global: GlobalOpts;
}

export interface CliVersionInfo {
  version: string;
  sha256: string;
  filename?: string;
  size?: number;
}

export interface HealthInfo {
  status: string;
  auth_required?: boolean;
  default_graph?: string;
  graphs?: unknown[];
  cli_version?: string;
  cli_sha256?: string;
}

export interface WorkspaceConfig {
  graph: string;
  backup_dir?: string;
  auto_backup?: boolean;
  url?: string;
}

export interface ResolvedWorkspace {
  rootDir: string;
  kgDir: string;
  backupDir: string;
  configPath: string;
  config: WorkspaceConfig;
}

export interface GraphBackupData {
  graph: string;
  last_seq: number;
  events_sha256: string;
  events_jsonl: string;
  snapshot: Record<string, unknown>;
}

export interface GraphRestoreData {
  status: "in_sync" | "restored";
  graph: string;
  previous_seq: number;
  last_seq: number;
  events_applied: number;
  forced: boolean;
}

export interface WorkspaceRegistryEntry {
  kg_dir: string;
  graph: string;
  updated_at: string;
}

export interface WatchWorkspaceResult {
  kg_dir: string;
  graph: string;
  status: "synced" | "in_sync" | "skipped_disabled" | "skipped_missing" | "skipped_conflict" | "error";
  last_seq?: number;
  message?: string;
}

export interface WatchPassResult {
  checked: number;
  synced: number;
  skipped: number;
  errors: number;
  workspaces: WatchWorkspaceResult[];
}

export interface ExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  readStdin: () => Promise<string>;
  isTty: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  scriptPath: string;
  execSelf: (args: string[], extraEnv: Record<string, string>) => number;
  runExternal: (cmd: string, args: string[]) => ExecResult;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl: typeof fetch;
}
