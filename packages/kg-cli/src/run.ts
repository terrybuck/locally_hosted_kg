import { buildToolArguments, parseArgv, parseJsonInputObject } from "./args.js";
import {
  buildAuthHeaders,
  callServerTool,
  fetchCliVersion,
  fetchHealth,
  fetchServerTools,
  isAuthError,
  type ClientCallOpts,
} from "./client.js";
import { resolveCommandSpec } from "./commands.js";
import { formatError, formatOutput, projectFields } from "./format.js";
import { buildToolSchemaView, renderAgentInstructions, renderHelp } from "./prompts.js";
import {
  KgCliError,
  type CliIo,
  type CommandSpec,
  type HealthInfo,
  type McpToolInfo,
  type ParsedInvocation,
  type ResolvedWorkspace,
} from "./types.js";
import { maybeAutoUpdate, readLocalScriptSha, runSelfUpdate } from "./updater.js";
import { KG_CLI_VERSION } from "./version.js";
import { runWatchCommand, runWorkspacesCommand } from "./watch.js";
import {
  applyWorkspaceDefaults,
  discoverWorkspace,
  isWriteToolName,
  maybeAutoBackupWorkspace,
  runBackupCommand,
  runInitCommand,
  runRestoreCommand,
  runSyncCommand,
} from "./workspace.js";

function makeClientOpts(io: CliIo, parsed: ParsedInvocation): ClientCallOpts {
  return {
    fetchImpl: io.fetchImpl,
    timeoutMs: parsed.global.timeoutMs,
    headers: buildAuthHeaders(parsed.global),
  };
}

function assertAuthenticatedHealth(health: HealthInfo): void {
  if (health.auth_required && health.graphs === undefined) {
    throw new KgCliError("AUTH_ERROR", "KG server requires Bearer authentication (missing or invalid KG_TOKEN)", {
      exitCode: 1,
      hint: "Set KG_TOKEN (or pass --token) matching the server's KG_API_TOKEN. If using a workspace .kg/config.json URL, also set KG_URL or pass --url.",
    });
  }
}

function emitData(io: CliIo, parsed: ParsedInvocation, data: unknown, toolOrCmd?: string): void {
  const projected = projectFields(data, parsed.global.fields);
  io.stdout(`${formatOutput(projected, parsed.global.format, toolOrCmd)}\n`);
}

async function resolveBaseJsonInput(
  io: CliIo,
  parsed: ParsedInvocation,
): Promise<Record<string, unknown>> {
  if (parsed.global.stdin || parsed.global.input === "-") {
    const raw = (await io.readStdin()).trim();
    return raw ? parseJsonInputObject(raw, "stdin") : {};
  }
  if (parsed.global.input !== undefined) {
    return parseJsonInputObject(parsed.global.input, "--input");
  }
  return {};
}

async function fetchOptionalCliVersion(url: string, opts: ClientCallOpts) {
  try {
    return await fetchCliVersion(url, opts);
  } catch (err) {
    if (isAuthError(err)) throw err;
    return undefined;
  }
}

async function runHealthCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace?: ResolvedWorkspace,
): Promise<void> {
  const opts = makeClientOpts(io, parsed);
  const [health, remoteCli] = await Promise.all([
    fetchHealth(parsed.global.url, opts),
    fetchOptionalCliVersion(parsed.global.url, opts),
  ]);
  assertAuthenticatedHealth(health);
  const localSha = readLocalScriptSha(io.scriptPath);
  const inSync = remoteCli?.sha256 ? remoteCli.sha256 === localSha : null;
  emitData(
    io,
    parsed,
    {
      ...health,
      url: parsed.global.url,
      workspace: workspace
        ? { graph: workspace.config.graph, backup_dir: workspace.backupDir, config_path: workspace.configPath }
        : null,
      cli: {
        version: KG_CLI_VERSION,
        path: io.scriptPath,
        sha256: localSha ?? null,
        server_version: remoteCli?.version ?? null,
        server_sha256: remoteCli?.sha256 ?? null,
        in_sync: inSync,
      },
    },
    "health",
  );
}

function parseRelevantOpts(io: CliIo, parsed: ParsedInvocation): {
  query: string;
  maxNodes: number;
  recent: string | undefined;
  jevUrl: string;
} {
  const query = parsed.positionals.join(" ").trim();
  if (!query) {
    throw new KgCliError("USAGE_ERROR", 'Usage: kg relevant "<query>" [--max-nodes N] [--recent "..."]', {
      exitCode: 2,
    });
  }
  const rawMax = parsed.flags["max-nodes"];
  const parsedMax = typeof rawMax === "string" ? Number(rawMax) : Number.NaN;
  const maxNodes = Number.isInteger(parsedMax) ? parsedMax : 10;
  const recent = typeof parsed.flags.recent === "string" ? parsed.flags.recent : undefined;
  const jevUrl = (io.env.KG_JEV_URL?.trim() || "http://127.0.0.1:8788").replace(/\/+$/, "");
  return { query, maxNodes, recent, jevUrl };
}

async function tryJevRetrieve(
  io: CliIo,
  parsed: ParsedInvocation,
  opts: { query: string; maxNodes: number; recent: string | undefined; jevUrl: string },
): Promise<unknown | undefined> {
  try {
    const body: Record<string, unknown> = { query: opts.query, max_nodes: opts.maxNodes };
    if (parsed.global.graph) body.graph = parsed.global.graph;
    if (opts.recent) body.recent = opts.recent;
    const res = await io.fetchImpl(`${opts.jevUrl}/retrieve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(parsed.global.timeoutMs),
    });
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

async function runRelevantCommand(io: CliIo, parsed: ParsedInvocation): Promise<void> {
  const rel = parseRelevantOpts(io, parsed);
  const sidecarPayload = await tryJevRetrieve(io, parsed, rel);
  if (sidecarPayload !== undefined) {
    emitData(io, parsed, sidecarPayload, "relevant");
    return;
  }

  const opts = makeClientOpts(io, parsed);
  const graphArg = parsed.global.graph ? { graph: parsed.global.graph } : {};
  const [search, frontier] = await Promise.all([
    callServerTool(parsed.global.url, "search_nodes", { ...graphArg, query: rel.query, limit: rel.maxNodes }, opts),
    callServerTool(parsed.global.url, "get_frontier", { ...graphArg, limit: Math.min(rel.maxNodes, 10) }, opts),
  ]);
  emitData(
    io,
    parsed,
    {
      mode: "deterministic_fallback",
      query: rel.query,
      jev_url: rel.jevUrl,
      search,
      frontier,
    },
    "relevant",
  );
}

async function runBriefCommand(io: CliIo, parsed: ParsedInvocation): Promise<void> {
  const opts = makeClientOpts(io, parsed);
  const graphArg = parsed.global.graph ? { graph: parsed.global.graph } : {};
  const [health, frontier, pendingDecisions, audit] = await Promise.all([
    fetchHealth(parsed.global.url, opts),
    callServerTool(parsed.global.url, "get_frontier", graphArg, opts),
    callServerTool(parsed.global.url, "get_pending_decisions", graphArg, opts),
    callServerTool(parsed.global.url, "audit_graph", graphArg, opts),
  ]);
  emitData(
    io,
    parsed,
    {
      graph: parsed.global.graph ?? health.default_graph ?? null,
      health,
      frontier,
      pending_decisions: pendingDecisions,
      audit,
    },
    "brief",
  );
}

async function runToolsCommand(io: CliIo, parsed: ParsedInvocation): Promise<void> {
  const tools = await fetchServerTools(parsed.global.url, makeClientOpts(io, parsed));
  const list = tools.map((t) => {
    const spec = resolveCommandSpec(t.name);
    return {
      tool: t.name,
      command: spec?.name ?? `call ${t.name}`,
      required: t.inputSchema?.required ?? [],
      description: t.description,
    };
  });
  emitData(io, parsed, { count: list.length, tools: list }, "tools");
}

async function runSchemaCommand(io: CliIo, parsed: ParsedInvocation): Promise<void> {
  const target = parsed.positionals[0];
  if (!target) {
    throw new KgCliError("USAGE_ERROR", "Usage: kg schema <command-or-tool>", {
      exitCode: 2,
      hint: "Run `kg tools` to list available tools.",
    });
  }
  const spec = resolveCommandSpec(target);
  const toolName = spec?.tool ?? target;
  const tools = await fetchServerTools(parsed.global.url, makeClientOpts(io, parsed));
  const found = tools.find((t) => t.name === toolName);
  if (!found) {
    throw new KgCliError("UNKNOWN_COMMAND", `Tool not found on server: ${target}`, {
      exitCode: 2,
      hint: "Run `kg tools` to see all available server tools.",
    });
  }
  emitData(io, parsed, buildToolSchemaView(found, spec), "schema");
}

interface BatchStep {
  tool: string;
  args?: Record<string, unknown>;
}

function parseBatchSteps(raw: string): BatchStep[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KgCliError("VALIDATION_ERROR", "Invalid JSON for kg batch", { exitCode: 2 });
  }
  if (!Array.isArray(parsed)) {
    throw new KgCliError("VALIDATION_ERROR", "kg batch expects a JSON array of {tool, args} items", {
      exitCode: 2,
    });
  }
  return parsed as BatchStep[];
}

function applyBatchDefaults(
  args: Record<string, unknown>,
  parsed: ParsedInvocation,
): Record<string, unknown> {
  const merged = { ...args };
  if (parsed.global.graph && merged.graph === undefined) merged.graph = parsed.global.graph;
  if (parsed.global.actor && merged.actor === undefined) merged.actor = parsed.global.actor;
  return merged;
}

async function executeBatchStep(
  io: CliIo,
  parsed: ParsedInvocation,
  step: BatchStep,
  opts: ClientCallOpts,
): Promise<Record<string, unknown>> {
  const spec = resolveCommandSpec(step.tool);
  const toolName = spec?.tool ?? step.tool;
  const args = applyBatchDefaults(step.args ?? {}, parsed);
  if (parsed.global.dryRun) {
    return { tool: toolName, dry_run: true, arguments: args };
  }
  const data = await callServerTool(parsed.global.url, toolName, args, opts);
  return { tool: toolName, ok: true, data };
}

async function readBatchInputRaw(io: CliIo, parsed: ParsedInvocation): Promise<string> {
  const raw =
    parsed.global.stdin || parsed.global.input === "-"
      ? await io.readStdin()
      : parsed.global.input ?? "";
  if (raw.trim()) return raw;
  throw new KgCliError("USAGE_ERROR", "kg batch requires --input '[...]' or --stdin", {
    exitCode: 2,
  });
}

async function runBatchStepSafe(
  io: CliIo,
  parsed: ParsedInvocation,
  step: BatchStep,
  opts: ClientCallOpts,
  continueOnError: boolean,
): Promise<Record<string, unknown>> {
  try {
    return await executeBatchStep(io, parsed, step, opts);
  } catch (err) {
    if (!continueOnError) throw err;
    const formatted = formatError(err, false);
    return { tool: step.tool, ok: false, error: JSON.parse(formatted.text) };
  }
}

async function runBatchCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace?: ResolvedWorkspace,
): Promise<void> {
  const steps = parseBatchSteps(await readBatchInputRaw(io, parsed));
  const continueOnError = parsed.flags["continue-on-error"] === true;
  const opts = makeClientOpts(io, parsed);
  const results: Record<string, unknown>[] = [];
  let hadWrite = false;
  for (const step of steps) {
    const res = await runBatchStepSafe(io, parsed, step, opts, continueOnError);
    if (res.ok === true && isWriteToolName(String(res.tool))) hadWrite = true;
    results.push(res);
  }
  if (hadWrite && !parsed.global.dryRun) {
    await maybeAutoBackupWorkspace(io, parsed, workspace, opts);
  }
  emitData(io, parsed, { count: results.length, results }, "batch");
}

function findServerTool(tools: McpToolInfo[], toolName: string): McpToolInfo {
  const match = tools.find((t) => t.name === toolName);
  if (match) return match;
  throw new KgCliError("UNKNOWN_COMMAND", `Unknown command or server tool: ${toolName}`, {
    exitCode: 2,
    hint: "Run `kg --help` for built-in commands or `kg tools` for live server tools.",
  });
}

async function runToolDispatch(
  io: CliIo,
  parsed: ParsedInvocation,
  toolName: string,
  spec?: CommandSpec,
  workspace?: ResolvedWorkspace,
): Promise<void> {
  const opts = makeClientOpts(io, parsed);
  const tools = await fetchServerTools(parsed.global.url, opts);
  const toolInfo = findServerTool(tools, toolName);
  const baseInput = await resolveBaseJsonInput(io, parsed);
  const args = buildToolArguments(parsed, toolInfo.inputSchema ?? {}, baseInput, spec);

  if (parsed.global.dryRun) {
    emitData(io, parsed, { dry_run: true, tool: toolInfo.name, arguments: args });
    return;
  }
  const result = await callServerTool(parsed.global.url, toolInfo.name, args, opts);
  if (isWriteToolName(toolInfo.name, toolInfo)) {
    await maybeAutoBackupWorkspace(io, parsed, workspace, opts);
  }
  emitData(io, parsed, result, toolInfo.name);
}

async function runCallCommand(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace?: ResolvedWorkspace,
): Promise<void> {
  const toolName = parsed.positionals[0];
  if (!toolName) {
    throw new KgCliError("USAGE_ERROR", "Usage: kg call <tool_name> [--flag val | --input '{...}']", {
      exitCode: 2,
    });
  }
  const trimmed: ParsedInvocation = {
    ...parsed,
    positionals: parsed.positionals.slice(1),
  };
  await runToolDispatch(io, trimmed, toolName, resolveCommandSpec(toolName), workspace);
}

type BuiltinHandler = (
  io: CliIo,
  parsed: ParsedInvocation,
  workspace?: ResolvedWorkspace,
) => Promise<void>;

const BUILTIN_COMMANDS: Record<string, BuiltinHandler> = {
  help: async (io) => { io.stdout(`${renderHelp()}\n`); },
  version: async (io, parsed) => {
    emitData(io, parsed, {
      version: KG_CLI_VERSION,
      path: io.scriptPath,
      sha256: readLocalScriptSha(io.scriptPath) ?? null,
    });
  },
  prompt: async (io) => { io.stdout(`${renderAgentInstructions()}\n`); },
  instructions: async (io) => { io.stdout(`${renderAgentInstructions()}\n`); },
  health: runHealthCommand,
  doctor: runHealthCommand,
  brief: runBriefCommand,
  relevant: runRelevantCommand,
  tools: runToolsCommand,
  schema: runSchemaCommand,
  batch: runBatchCommand,
  call: runCallCommand,
  init: async (io, parsed) => {
    emitData(io, parsed, await runInitCommand(io, parsed, makeClientOpts(io, parsed)), "init");
  },
  backup: async (io, parsed, workspace) => {
    emitData(io, parsed, await runBackupCommand(io, parsed, workspace, makeClientOpts(io, parsed)), "backup");
  },
  restore: async (io, parsed, workspace) => {
    emitData(io, parsed, await runRestoreCommand(io, parsed, workspace, makeClientOpts(io, parsed)), "restore");
  },
  sync: async (io, parsed, workspace) => {
    emitData(io, parsed, await runSyncCommand(io, parsed, workspace, makeClientOpts(io, parsed)), "sync");
  },
  watch: async (io, parsed) => {
    emitData(io, parsed, await runWatchCommand(io, parsed, makeClientOpts(io, parsed)), "watch");
  },
  workspaces: async (io, parsed) => {
    emitData(io, parsed, runWorkspacesCommand(io, parsed), "workspaces");
  },
  update: async (io, parsed) => { emitData(io, parsed, await runSelfUpdate(io, parsed), "update"); },
  "self-update": async (io, parsed) => {
    emitData(io, parsed, await runSelfUpdate(io, parsed), "update");
  },
};

async function handleHelpFlag(io: CliIo, parsed: ParsedInvocation): Promise<void> {
  if (!parsed.command || parsed.command in BUILTIN_COMMANDS) {
    io.stdout(`${renderHelp()}\n`);
    return;
  }
  await runSchemaCommand(io, { ...parsed, positionals: [parsed.command] });
}

async function dispatchParsed(
  io: CliIo,
  parsed: ParsedInvocation,
  workspace?: ResolvedWorkspace,
): Promise<void> {
  if (parsed.global.version) {
    await BUILTIN_COMMANDS.version(io, parsed, workspace);
    return;
  }
  if (!parsed.command || parsed.global.help) {
    await handleHelpFlag(io, parsed);
    return;
  }
  const builtin = BUILTIN_COMMANDS[parsed.command];
  if (builtin) {
    await builtin(io, parsed, workspace);
    return;
  }
  const spec = resolveCommandSpec(parsed.command);
  await runToolDispatch(io, parsed, spec?.tool ?? parsed.command, spec, workspace);
}

export async function runCli(rawArgs: string[], io: CliIo): Promise<number> {
  try {
    const parsed = parseArgv(rawArgs, io.env, io.isTty);
    const workspace = discoverWorkspace(io.cwd, parsed.global.dir);
    applyWorkspaceDefaults(parsed, workspace);
    const reexecExit = await maybeAutoUpdate(io, parsed, rawArgs);
    if (reexecExit !== undefined) return reexecExit;
    await dispatchParsed(io, parsed, workspace);
    return 0;
  } catch (err) {
    const formatted = formatError(err, io.isTty);
    io.stderr(`${formatted.text}\n`);
    return formatted.exitCode;
  }
}
