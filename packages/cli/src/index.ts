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

const USAGE_TEXT = `Usage:
  sync-artifacts <graph> --repo <path>
  replay <graph>
  restore <graph> <path-to-events.jsonl> [--force]     (human-only: allows --force & new approvals)
  clear <graph> --confirm <graph>                      (human-only: intentionally wipes a graph)
  snapshot <graph>
  approve <graph> <decision-id> [--reject | --defer] [--note "..."] [--actor "human"]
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

  const handler = COMMANDS[cmd];
  if (!handler) {
    throw new Error(`Unknown command: ${cmd}`);
  }

  const parsed = parseArgs(rawArgs);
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
