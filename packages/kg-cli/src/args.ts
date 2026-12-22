import {
  KgCliError,
  type CommandSpec,
  type GlobalOpts,
  type JsonSchemaObject,
  type JsonSchemaProperty,
  type OutputFormat,
  type ParsedInvocation,
} from "./types.js";
import { DEFAULT_KG_URL, DEFAULT_TIMEOUT_MS } from "./version.js";

const VALID_FORMATS = new Set<OutputFormat>(["json", "compact", "summary"]);

function parseFormat(raw: string): OutputFormat {
  if (VALID_FORMATS.has(raw as OutputFormat)) return raw as OutputFormat;
  throw new KgCliError("USAGE_ERROR", `Invalid --format "${raw}" (use json, compact, or summary)`, {
    exitCode: 2,
  });
}

function parsePositiveInt(raw: string, flagName: string): number {
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  throw new KgCliError("USAGE_ERROR", `Flag --${flagName} must be a positive integer`, {
    exitCode: 2,
  });
}

function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

type GlobalValueSetter = (global: GlobalOpts, val: string) => void;

const GLOBAL_VALUE_SETTERS: Record<string, GlobalValueSetter> = {
  url: (g, v) => { g.url = v.replace(/\/+$/, ""); g.urlExplicit = true; g.urlSource = "flag"; },
  u: (g, v) => { g.url = v.replace(/\/+$/, ""); g.urlExplicit = true; g.urlSource = "flag"; },
  token: (g, v) => { g.token = v.trim() || undefined; },
  graph: (g, v) => { g.graph = v; },
  g: (g, v) => { g.graph = v; },
  actor: (g, v) => { g.actor = v; },
  a: (g, v) => { g.actor = v; },
  rationale: (g, v) => { g.rationale = v; },
  r: (g, v) => { g.rationale = v; },
  dir: (g, v) => { g.dir = v; },
  input: (g, v) => { g.input = v; },
  i: (g, v) => { g.input = v; },
  fields: (g, v) => { g.fields = splitCsv(v); },
  format: (g, v) => { g.format = parseFormat(v); },
  f: (g, v) => { g.format = parseFormat(v); },
  timeout: (g, v) => { g.timeoutMs = parsePositiveInt(v, "timeout"); },
};

type GlobalBoolSetter = (global: GlobalOpts) => void;

const GLOBAL_BOOL_SETTERS: Record<string, GlobalBoolSetter> = {
  compact: (g) => { g.format = "compact"; },
  json: (g) => { g.format = "json"; },
  summary: (g) => { g.format = "summary"; },
  "dry-run": (g) => { g.dryRun = true; },
  "no-update": (g) => { g.noUpdate = true; },
  "no-backup": (g) => { g.noBackup = true; },
  stdin: (g) => { g.stdin = true; },
  help: (g) => { g.help = true; },
  h: (g) => { g.help = true; },
  version: (g) => { g.version = true; },
  v: (g) => { g.version = true; },
};

function isEnvFlagEnabled(val: string | undefined): boolean {
  return val === "1" || val === "true";
}

function resolveDefaultFormat(envFormat: string | undefined, isTty: boolean): OutputFormat {
  if (envFormat && VALID_FORMATS.has(envFormat as OutputFormat)) {
    return envFormat as OutputFormat;
  }
  return isTty ? "json" : "compact";
}

function trimmedOrUndefined(val: string | undefined): string | undefined {
  const trimmed = val?.trim();
  return trimmed || undefined;
}

function createDefaultGlobalOpts(env: NodeJS.ProcessEnv, isTty: boolean): GlobalOpts {
  const envUrl = trimmedOrUndefined(env.KG_URL);
  return {
    url: (envUrl ?? DEFAULT_KG_URL).replace(/\/+$/, ""),
    urlExplicit: Boolean(envUrl),
    urlSource: envUrl ? "env" : "default",
    token: trimmedOrUndefined(env.KG_TOKEN),
    cfAccessClientId: trimmedOrUndefined(env.KG_CF_ACCESS_CLIENT_ID),
    cfAccessClientSecret: trimmedOrUndefined(env.KG_CF_ACCESS_CLIENT_SECRET),
    graph: env.KG_GRAPH || undefined,
    actor: env.KG_ACTOR || undefined,
    dir: env.KG_DIR || undefined,
    format: resolveDefaultFormat(env.KG_FORMAT, isTty),
    dryRun: false,
    noUpdate: isEnvFlagEnabled(env.KG_NO_AUTO_UPDATE),
    noBackup: isEnvFlagEnabled(env.KG_NO_AUTO_BACKUP),
    stdin: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    help: false,
    version: false,
  };
}

function addLocalFlag(
  flags: Record<string, string | boolean | string[]>,
  key: string,
  value: string | boolean,
): void {
  const existing = flags[key];
  if (existing === undefined) {
    flags[key] = value;
  } else if (Array.isArray(existing)) {
    existing.push(String(value));
  } else {
    flags[key] = [String(existing), String(value)];
  }
}

function splitFlagToken(token: string): { key: string; inlineValue?: string } {
  const stripped = token.startsWith("--") ? token.slice(2) : token.slice(1);
  const eqIdx = stripped.indexOf("=");
  if (eqIdx === -1) return { key: stripped };
  return { key: stripped.slice(0, eqIdx), inlineValue: stripped.slice(eqIdx + 1) };
}

function isNextValueToken(next: string | undefined): next is string {
  if (next === undefined) return false;
  if (next === "-") return true;
  return !next.startsWith("-") || /^-\d/.test(next);
}

function consumeLocalFlag(
  argv: string[],
  idx: number,
  key: string,
  inlineValue: string | undefined,
  flags: Record<string, string | boolean | string[]>,
): number {
  if (inlineValue !== undefined) {
    addLocalFlag(flags, key, inlineValue);
    return idx;
  }
  if (isNextValueToken(argv[idx + 1])) {
    addLocalFlag(flags, key, argv[idx + 1]);
    return idx + 1;
  }
  const negated = key.startsWith("no-");
  addLocalFlag(flags, negated ? key.slice(3) : key, !negated);
  return idx;
}

function consumeGlobalValueFlag(
  argv: string[],
  idx: number,
  key: string,
  inlineValue: string | undefined,
  global: GlobalOpts,
): number {
  const val = inlineValue ?? argv[idx + 1];
  if (val === undefined) {
    throw new KgCliError("USAGE_ERROR", `Missing value for flag --${key}`, { exitCode: 2 });
  }
  GLOBAL_VALUE_SETTERS[key](global, val);
  return inlineValue === undefined ? idx + 1 : idx;
}

const SUMMARY_VALUE_COMMANDS = new Set([
  "finding",
  "record-finding",
  "record_finding",
  "set-gate",
  "gate",
  "update_artifact_gate",
  "upsert-artifact",
  "artifact",
  "upsert_artifact",
]);

function isSummaryValueFlag(
  key: string,
  inlineValue: string | undefined,
  command: string | undefined,
  nextToken: string | undefined,
): boolean {
  if (key !== "summary" || inlineValue !== undefined) return false;
  if (!command || !SUMMARY_VALUE_COMMANDS.has(command)) return false;
  return isNextValueToken(nextToken);
}

function consumeFlagToken(
  argv: string[],
  idx: number,
  global: GlobalOpts,
  flags: Record<string, string | boolean | string[]>,
  command: string | undefined,
): number {
  const { key, inlineValue } = splitFlagToken(argv[idx]);
  if (isSummaryValueFlag(key, inlineValue, command, argv[idx + 1])) {
    return consumeLocalFlag(argv, idx, key, inlineValue, flags);
  }
  if (inlineValue === undefined && key in GLOBAL_BOOL_SETTERS) {
    GLOBAL_BOOL_SETTERS[key](global);
    return idx;
  }
  if (key in GLOBAL_VALUE_SETTERS) {
    return consumeGlobalValueFlag(argv, idx, key, inlineValue, global);
  }
  return consumeLocalFlag(argv, idx, key, inlineValue, flags);
}

function isFlagToken(token: string, endOfFlags: boolean): boolean {
  return !endOfFlags && token.startsWith("-") && token.length > 1;
}

export function parseArgv(
  argv: string[],
  env: NodeJS.ProcessEnv,
  isTty: boolean,
): ParsedInvocation {
  const global = createDefaultGlobalOpts(env, isTty);
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  let command: string | undefined;
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!endOfFlags && token === "--") {
      endOfFlags = true;
    } else if (isFlagToken(token, endOfFlags)) {
      i = consumeFlagToken(argv, i, global, flags, command);
    } else if (!command) {
      command = token;
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags, global };
}

function primarySchemaType(prop?: JsonSchemaProperty): string | undefined {
  if (!prop?.type) return undefined;
  return Array.isArray(prop.type) ? prop.type.find((t) => t !== "null") : prop.type;
}

const TRUE_STRINGS = new Set(["true", "1", "yes"]);
const FALSE_STRINGS = new Set(["false", "0", "no"]);

function coerceBoolean(raw: unknown, key: string): boolean {
  if (typeof raw === "boolean") return raw;
  const lowered = String(raw).toLowerCase();
  if (TRUE_STRINGS.has(lowered)) return true;
  if (FALSE_STRINGS.has(lowered)) return false;
  throw new KgCliError("VALIDATION_ERROR", `Flag --${key} must be a boolean`, { exitCode: 2 });
}

function coerceNumber(raw: unknown, key: string, integer: boolean): number {
  const n = Number(raw);
  const valid = integer ? Number.isInteger(n) : Number.isFinite(n);
  if (valid) return n;
  throw new KgCliError(
    "VALIDATION_ERROR",
    `Flag --${key} must be a valid ${integer ? "integer" : "number"}`,
    { exitCode: 2 },
  );
}

function coerceArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const text = String(raw).trim();
  if (text.startsWith("[")) {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  }
  return splitCsv(text);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coerceObject(raw: unknown, key: string): Record<string, unknown> {
  if (isPlainRecord(raw)) return raw;
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (isPlainRecord(parsed)) return parsed;
  } catch {
    // handled below
  }
  throw new KgCliError("VALIDATION_ERROR", `Flag --${key} must be a valid JSON object`, {
    exitCode: 2,
  });
}

const SCHEMA_COERCERS: Record<string, (raw: unknown, key: string) => unknown> = {
  boolean: coerceBoolean,
  integer: (raw, key) => coerceNumber(raw, key, true),
  number: (raw, key) => coerceNumber(raw, key, false),
  array: (raw) => coerceArray(raw),
  object: coerceObject,
};

export function coerceValueForSchema(
  key: string,
  raw: unknown,
  prop?: JsonSchemaProperty,
): unknown {
  const kind = primarySchemaType(prop);
  const fn = kind ? SCHEMA_COERCERS[kind] : undefined;
  return fn ? fn(raw, key) : raw;
}

export function parseJsonInputObject(rawText: string, sourceLabel: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new KgCliError("VALIDATION_ERROR", `Invalid JSON in ${sourceLabel}`, {
      exitCode: 2,
      hint: "Pass a valid JSON object via --input '{...}' or pipe JSON with --stdin.",
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new KgCliError("VALIDATION_ERROR", `${sourceLabel} must be a JSON object`, {
      exitCode: 2,
    });
  }
  return parsed;
}

function normalizeFlagKey(key: string, spec?: CommandSpec): string {
  const aliased = spec?.flagAliases?.[key] ?? key;
  return aliased.replace(/-/g, "_");
}

function assignIfSchemaHas(
  args: Record<string, unknown>,
  props: Record<string, JsonSchemaProperty>,
  key: string,
  value: string | undefined,
): void {
  if (value && key in props && args[key] === undefined) {
    args[key] = value;
  }
}

function checkRequiredToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  schema: JsonSchemaObject,
): void {
  const required = schema.required ?? [];
  const missing = required.filter((k) => args[k] === undefined);
  if (missing.length === 0) return;
  throw new KgCliError(
    "VALIDATION_ERROR",
    `Missing required argument(s) for ${toolName}: ${missing.join(", ")}`,
    {
      exitCode: 2,
      hint: `Run \`kg schema ${toolName}\` to see required flags, or set KG_ACTOR / pass --input '{...}'.`,
    },
  );
}

function applyPositionalArgs(
  args: Record<string, unknown>,
  positionals: string[],
  positionalKeys: string[],
  props: Record<string, JsonSchemaProperty>,
): void {
  const count = Math.min(positionals.length, positionalKeys.length);
  for (let i = 0; i < count; i++) {
    const key = positionalKeys[i];
    args[key] = coerceValueForSchema(key, positionals[i], props[key]);
  }
}

export function buildToolArguments(
  parsed: ParsedInvocation,
  schema: JsonSchemaObject,
  baseInput: Record<string, unknown>,
  spec?: CommandSpec,
): Record<string, unknown> {
  const props = schema.properties ?? {};
  const args: Record<string, unknown> = { ...baseInput };
  applyPositionalArgs(args, parsed.positionals, spec?.positionals ?? [], props);
  for (const [rawKey, rawVal] of Object.entries(parsed.flags)) {
    const key = normalizeFlagKey(rawKey, spec);
    args[key] = coerceValueForSchema(key, rawVal, props[key]);
  }
  assignIfSchemaHas(args, props, "graph", parsed.global.graph);
  assignIfSchemaHas(args, props, "actor", parsed.global.actor);
  assignIfSchemaHas(args, props, "rationale", parsed.global.rationale);
  checkRequiredToolArgs(spec?.tool ?? parsed.command ?? "tool", args, schema);
  return args;
}
