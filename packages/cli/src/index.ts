import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  ExportViewTypeSchema,
  GraphStore,
  auditGraph,
  exportCanonicalSnapshot,
  exportView,
  getChangeLog,
  getDecisionHistory,
  getNodeHistory,
  listGraphs,
  type ChangeScope,
} from "@repo-graphs/core";
import { syncRepoArtifacts } from "./sync-artifacts.js";
import {
  parseDotEnv,
  rotateTokensFile,
  type RotationTarget,
} from "./token-rotation.js";

const FALKORDB_URL = process.env.FALKORDB_URL ?? "redis://127.0.0.1:6379";
const GRAPHS_DIR = process.env.GRAPHS_DIR ?? path.resolve(process.cwd(), "graphs");
const DEFAULT_GRAPH = process.env.DEFAULT_GRAPH ?? "repo_graphs";

const VALUE_FLAGS = new Set([
  "--graph",
  "--repo",
  "--note",
  "--actor",
  "--view",
  "--scope",
  "--since",
  "--until",
  "--limit",
  "--confirm",
  "--env",
  "--target",
  "--grace-hours",
]);

interface ParsedArgs {
  positionals: string[];
  getStr(flag: string): string | undefined;
  has(flag: string): boolean;
}

function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (VALUE_FLAGS.has(a) && i + 1 < args.length) {
        flags.set(a, args[++i]);
      } else {
        flags.set(a, true);
      }
    } else {
      positionals.push(a);
    }
  }
  return {
    positionals,
    getStr: (k) => (typeof flags.get(k) === "string" ? (flags.get(k) as string) : undefined),
    has: (k) => flags.has(k),
  };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function parseOptionalNumber(val?: string): number | undefined {
  return val ? Number(val) : undefined;
}

type CliHandler = (store: GraphStore, parsed: ParsedArgs) => Promise<void>;

async function runApprove(store: GraphStore, { positionals, getStr, has }: ParsedArgs): Promise<void> {
  const [graph, decisionId] = positionals;
  if (!graph || !decisionId) {
    throw new Error("Usage: approve <graph> <decision-id> [--reject | --defer] [--note '...']");
  }
  const decision = has("--reject") ? "rejected" : has("--defer") ? "deferred" : "accepted";
  const note = getStr("--note") ?? `Human ${decision} via CLI`;
  const actor = getStr("--actor") ?? "human:cli";
  const ev = await store.commitOp(graph, actor, note, "approve_decision", {
    id: decisionId,
    decision,
    note,
  });
  const snap = await exportCanonicalSnapshot(store, graph);
  store.eventLog.writeSnapshot(graph, snap);
  printJson({ seq: ev.seq, id: decisionId, decision, note });
}

async function runRestore(store: GraphStore, { positionals, has }: ParsedArgs): Promise<void> {
  const [graph, eventsFile] = positionals;
  if (!graph || !eventsFile) {
    throw new Error("Usage: restore <graph> <path-to-events.jsonl> [--force]");
  }
  const raw = fs.readFileSync(path.resolve(eventsFile), "utf8");
  const res = await store.restoreGraphFromLog(graph, raw, {
    force: has("--force"),
    allowForce: true,
    allowNewApprovals: true,
  });
  const snap = await exportCanonicalSnapshot(store, graph);
  const snapPath = store.eventLog.writeSnapshot(graph, snap);
  printJson({ ...res, snapshot_path: snapPath, counts: snap.counts });
}

async function runClear(store: GraphStore, { positionals, getStr }: ParsedArgs): Promise<void> {
  const [graph] = positionals;
  const confirmed = getStr("--confirm");
  if (!graph || confirmed !== graph) {
    throw new Error(
      `Usage: clear <graph> --confirm <graph> (human-only destructive reset; --confirm must exactly match <graph>)`,
    );
  }
  printJson(await store.clearGraph(graph));
}

async function runHistory(store: GraphStore, { positionals, getStr, has }: ParsedArgs): Promise<void> {
  const [graph, nodeId] = positionals;
  if (!graph || !nodeId) {
    throw new Error("Usage: history <graph> <node-id> [--no-edges] [--limit N]");
  }
  printJson(
    await getNodeHistory(store, graph, nodeId, {
      include_edges: !has("--no-edges"),
      limit: parseOptionalNumber(getStr("--limit")),
    }),
  );
}

const COMMANDS: Record<string, CliHandler> = {
  list: async (store) => printJson(await listGraphs(store)),
  "sync-artifacts": async (store, { positionals, getStr }) => {
    const graph = positionals[0] ?? DEFAULT_GRAPH;
    const repoDir = getStr("--repo") ?? process.cwd();
    printJson({ graph, ...(await syncRepoArtifacts(store, graph, repoDir)) });
  },
  replay: async (store, { positionals }) =>
    printJson(await store.replayGraph(positionals[0] ?? DEFAULT_GRAPH)),
  restore: runRestore,
  clear: runClear,
  snapshot: async (store, { positionals }) => {
    const graph = positionals[0] ?? DEFAULT_GRAPH;
    const snap = await exportCanonicalSnapshot(store, graph);
    const outPath = store.eventLog.writeSnapshot(graph, snap);
    printJson({ graph, path: outPath, last_seq: snap.last_seq, counts: snap.counts });
  },
  approve: runApprove,
  audit: async (store, { positionals }) =>
    printJson(await auditGraph(store, positionals[0] ?? DEFAULT_GRAPH)),
  export: async (store, { positionals, getStr }) => {
    const graph = positionals[0] ?? DEFAULT_GRAPH;
    const view = ExportViewTypeSchema.parse(getStr("--view") ?? "full");
    printJson(await exportView(store, graph, view));
  },
  history: runHistory,
  "decision-history": async (store, { positionals }) =>
    printJson(await getDecisionHistory(store, positionals[0] ?? DEFAULT_GRAPH)),
  changelog: async (store, { positionals, getStr, has }) => {
    const graph = positionals[0] ?? DEFAULT_GRAPH;
    printJson(
      await getChangeLog(store, graph, {
        scope: (getStr("--scope") ?? "all") as ChangeScope,
        since: getStr("--since"),
        until: getStr("--until"),
        actor: getStr("--actor"),
        exclude_seed: has("--exclude-seed"),
        limit: parseOptionalNumber(getStr("--limit")),
      }),
    );
  },
};

function parseRotationTarget(raw?: string): RotationTarget {
  if (!raw || raw === "api") return "api";
  if (raw === "admin" || raw === "both") return raw;
  throw new Error(`Invalid --target '${raw}'. Expected one of: api, admin, both`);
}

function updateWindowsUserKgToken(token: string): boolean {
  if (process.platform !== "win32") return false;
  const res = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "[Environment]::SetEnvironmentVariable('KG_TOKEN', $env:KG_ROTATED_TOKEN, 'User')",
    ],
    {
      env: { ...process.env, KG_ROTATED_TOKEN: token },
      stdio: "ignore",
    },
  );
  return res.status === 0;
}

function restartKgMcpContainer(envPath: string): boolean {
  const repoDir = path.dirname(envPath);
  const args = ["compose", "-f", "docker-compose.yml"];
  const cfCompose = path.join(repoDir, "docker-compose.cloudflare.yml");
  const envMap = fs.existsSync(envPath) ? parseDotEnv(fs.readFileSync(envPath, "utf8")) : new Map();
  if (fs.existsSync(cfCompose) && (envMap.get("CLOUDFLARE_TUNNEL_TOKEN") ?? "").trim()) {
    args.push("-f", "docker-compose.cloudflare.yml");
  }
  args.push("up", "-d", "kg-mcp");
  const res = spawnSync("docker", args, { cwd: repoDir, stdio: "inherit" });
  return res.status === 0;
}

function runRotateTokens(parsed: ParsedArgs): void {
  const envPath = parsed.getStr("--env") ?? path.resolve(process.cwd(), ".env");
  const target = parseRotationTarget(parsed.getStr("--target"));
  const graceRaw = parsed.getStr("--grace-hours");
  const graceHours = graceRaw !== undefined ? Number(graceRaw) : 24;
  const revokePreviousOnly = parsed.has("--revoke-previous");
  const dryRun = parsed.has("--dry-run");

  const result = rotateTokensFile(envPath, {
    target,
    graceHours,
    revokePreviousOnly,
    dryRun,
  });

  const userEnvUpdated =
    !dryRun && parsed.has("--update-user-env") && result.rotated.api
      ? updateWindowsUserKgToken(result.rotated.api.token)
      : false;
  const restarted = !dryRun && parsed.has("--restart") ? restartKgMcpContainer(result.envPath) : false;

  printJson({
    env_path: result.envPath,
    dry_run: result.dryRun,
    target,
    rotated: result.rotated,
    revoked_previous: result.revokedPrevious,
    user_env_updated: userEnvUpdated,
    restarted,
  });
}

const USAGE_TEXT = `Usage:
  sync-artifacts <graph> --repo <path>
  replay <graph>
  restore <graph> <path-to-events.jsonl> [--force]     (human-only: allows --force & new approvals)
  clear <graph> --confirm <graph>                      (human-only: intentionally wipes a graph)
  snapshot <graph>
  approve <graph> <decision-id> [--reject | --defer] [--note "..."] [--actor "human"]
  rotate-tokens [--target api|admin|both] [--grace-hours 24] [--revoke-previous] [--env .env] [--update-user-env] [--restart] [--dry-run]
  audit <graph>
  export <graph> [--view mvp_roadmap|critical_path|decisions|tech_debt|history|full]
  history <graph> <node-id> [--no-edges] [--limit N]
  decision-history <graph>
  changelog <graph> [--scope decisions|plan|implementation|all] [--since <iso>] [--actor <name>] [--exclude-seed] [--limit N]
  list`;

async function main() {
  const [cmd, ...rawArgs] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(USAGE_TEXT);
    return;
  }

  const parsed = parseArgs(rawArgs);
  if (cmd === "rotate-tokens") {
    runRotateTokens(parsed);
    return;
  }

  const handler = COMMANDS[cmd];
  if (!handler) {
    throw new Error(`Unknown command: ${cmd}`);
  }

  const store = await GraphStore.connect({
    falkorUrl: FALKORDB_URL,
    graphsDir: GRAPHS_DIR,
  });

  try {
    await handler(store, parsed);
  } finally {
    await store.close();
  }
}

main().catch((err) => {
  console.error("[cli] Error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
