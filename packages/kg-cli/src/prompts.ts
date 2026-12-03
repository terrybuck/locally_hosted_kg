import { COMMAND_SPECS } from "./commands.js";
import type { CommandSpec, JsonSchemaProperty, McpToolInfo } from "./types.js";
import { KG_CLI_VERSION } from "./version.js";

function padRight(text: string, width: number): string {
  return text.length >= width ? `${text} ` : `${text}${" ".repeat(width - text.length)}`;
}

function formatSpecLine(spec: CommandSpec): string {
  const pos = spec.positionals.map((p) => `<${p}>`).join(" ");
  const left = pos ? `${spec.name} ${pos}` : spec.name;
  return `  ${padRight(left, 34)}${spec.summary}`;
}

export function renderHelp(): string {
  const reads = COMMAND_SPECS.filter((s) => s.category === "read").map(formatSpecLine).join("\n");
  const writes = COMMAND_SPECS.filter((s) => s.category === "write").map(formatSpecLine).join("\n");
  return [
    `kg v${KG_CLI_VERSION} — Self-updating, AI-optimized Knowledge Graph CLI`,
    "",
    "SESSION, WORKSPACE (.kg/) & DISCOVERY:",
    "  init [graph] [--dir P] [--backup-dir D]  Initialize .kg/config.json, register & sync local folder",
    "  sync [--dir P]                    Reconcile local .kg/events.jsonl with the KG server",
    "  backup [--dir P]                  Export server events.jsonl + snapshot.json into local .kg/",
    "  restore [--dir P]                 Fast-forward local .kg/events.jsonl into the KG server",
    "  watch [--once] [--interval ms]    Mirror server mutations (MCP + CLI) into registered .kg/ folders",
    "  workspaces [--prune]              List registered local .kg/ workspaces on this host",
    "  brief                             One-shot session briefing (health + frontier + decisions + audit)",
    "  health | doctor                   Verify KG server, graphs, workspace, and CLI sync status",
    "  tools                             Live list of all tools exposed by the KG server",
    "  schema <tool>                     Exact JSON schema + example invocation for any tool",
    "  call <tool> [flags|--input JSON]  Invoke any server tool dynamically by MCP name",
    "  batch [--input JSON|--stdin]      Run an array of {tool, args} calls in one command",
    "  prompt                            Print ready-to-paste instructions for Antigravity / Copilot",
    "  update [--check] [--source S]     Self-update kg from local KG server or GitHub (gh)",
    "",
    "READ COMMANDS:",
    reads,
    "",
    "WRITE COMMANDS (require -a/--actor or KG_ACTOR and -r/--rationale; auto-backs up to .kg/):",
    writes,
    "",
    "GLOBAL FLAGS & ENV:",
    "  -u, --url <url>        KG server URL (env: KG_URL, default http://127.0.0.1:8787)",
    "  --token <token>        Bearer API token (prefer KG_TOKEN env var; optional CF Access: KG_CF_ACCESS_CLIENT_ID/SECRET)",
    "  -g, --graph <name>     Target graph (env: KG_GRAPH, or auto-detected from .kg/config.json)",
    "  -a, --actor <name>     Write actor (env: KG_ACTOR, e.g. agent:antigravity)",
    "  -r, --rationale <txt>  Audit rationale for write mutations",
    "  --dir <path>           Local project folder or .kg directory (env: KG_DIR)",
    "  --compact|--json|--summary  Output format (auto: compact JSON in pipes/AI, pretty in TTY)",
    "  --fields a,b,c         Project top-level or array item fields to save tokens",
    "  -i, --input <json>     Merge JSON object payload (use --stdin to read JSON from stdin)",
    "  --dry-run              Show resolved tool + arguments without mutating",
    "  --no-backup            Skip automatic .kg/ backup after write (env: KG_NO_AUTO_BACKUP=1)",
    "  --no-update            Skip automatic CLI update check (env: KG_NO_AUTO_UPDATE=1)",
  ].join("\n");
}

export function renderAgentInstructions(): string {
  return [
    "# Knowledge Graph CLI (`kg`) — Agent Instructions",
    "",
    "Use the local `kg` CLI to inspect project plans, decisions, blockers, and record progress.",
    "Output is compact JSON by default when run non-interactively (add `--summary` for dense text).",
    "When a project repo or local folder contains `.kg/config.json`, `kg` auto-selects its graph and auto-backs up `events.jsonl` + `snapshot.json` into `.kg/` on every write.",
    "",
    "## Session Start (1 command)",
    "```bash",
    "export KG_ACTOR=agent:antigravity   # or agent:copilot",
    "kg sync                             # optional after git pull/checkout: sync local .kg/ <-> KG server",
    "kg brief --summary                  # health + ready/in-progress frontier + pending ADRs + audit",
    "```",
    "",
    "## Core Workflow",
    "1. **First time in a repo or local folder**: `kg init [graph_name]` creates `.kg/config.json` and syncs `.kg/`.",
    "2. **Pick work**: `kg frontier --summary` then `kg context <action_id>` for full briefing.",
    "3. **Start work**: `kg set-status <action_id> in_progress -r \"Starting implementation\"`",
    "4. **Inspect history / decisions**: `kg decisions`, `kg history <id>`, `kg search <keyword>`",
    "5. **Complete work (evidence required)**:",
    "   `kg set-status <action_id> done -e \"PR #N / tests pass\" -r \"Completed slice\"`",
    "6. **Complex payloads (multi-line / arrays)**: pass `--input '{...}'` or pipe JSON with `--stdin`.",
    "7. **Discover any tool or flag**: `kg tools` and `kg schema <tool>` (always live from server).",
    "8. **Verify writes safely**: add `--dry-run` before mutating if unsure of payload shape.",
    "",
    "## Guardrails",
    "- Never hard-delete nodes; use `supersede-action`, `set-status ... obsolete|deferred`, or `resolve-finding`.",
    "- Architectural decisions created with `propose-decision` stay `proposed` until human-approved.",
    "- Commit `.kg/events.jsonl` and `.kg/snapshot.json` alongside your code changes so the graph stays versioned with the repo.",
    "- `kg` auto-updates from the running KG server (`http://127.0.0.1:8787`); run `kg update` manually anytime.",
  ].join("\n");
}

function summarizeSchemaProp(name: string, prop: JsonSchemaProperty, required: Set<string>) {
  return {
    name,
    flag: `--${name.replace(/_/g, "-")}`,
    type: prop.type ?? "unknown",
    required: required.has(name),
    enum: prop.enum,
    default: prop.default,
    description: prop.description,
  };
}

function readSchemaProps(tool: McpToolInfo): Record<string, JsonSchemaProperty> {
  return tool.inputSchema?.properties ?? {};
}

function readRequiredSet(tool: McpToolInfo): Set<string> {
  return new Set(tool.inputSchema?.required ?? []);
}

export function buildToolSchemaView(tool: McpToolInfo, spec?: CommandSpec): Record<string, unknown> {
  const required = readRequiredSet(tool);
  const props = readSchemaProps(tool);
  const command = spec ? spec.name : `call ${tool.name}`;
  const example = spec ? spec.example : `kg call ${tool.name} --input '{}'`;
  return {
    tool: tool.name,
    command,
    aliases: spec ? spec.aliases : [],
    description: tool.description,
    positionals: spec ? spec.positionals : [],
    parameters: Object.entries(props).map(([name, prop]) =>
      summarizeSchemaProp(name, prop, required),
    ),
    example,
  };
}
