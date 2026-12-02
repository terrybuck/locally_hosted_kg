import { GraphNameSchema, type GraphEvent } from "./schema.js";
import type { GraphStore } from "./store.js";
import { positiveLimitOrDefault } from "./queries-helpers.js";

export type ChangeScope = "decisions" | "plan" | "implementation" | "all";

const SUMMARY_FIELDS = [
  "title",
  "status",
  "decision",
  "priority",
  "evidence",
  "gate_status",
  "new_parent_id",
  "resolution",
  "reason",
  "note",
] as const;

const SCOPE_RULES: Record<
  Exclude<ChangeScope, "all">,
  { ops: ReadonlySet<string>; linkRels: ReadonlySet<string> }
> = {
  decisions: {
    ops: new Set([
      "propose_decision",
      "seed_decision",
      "approve_decision",
      "propose_decision_supersede",
    ]),
    linkRels: new Set(["GOVERNED_BY", "IMPLEMENTS"]),
  },
  plan: {
    ops: new Set([
      "upsert_phase",
      "upsert_constraint",
      "upsert_action",
      "update_action",
      "reparent_action",
      "supersede_action",
    ]),
    linkRels: new Set(["DEPENDS_ON", "PART_OF"]),
  },
  implementation: {
    ops: new Set([
      "update_action_status",
      "upsert_artifact",
      "update_artifact_gate",
      "record_finding",
      "resolve_finding",
    ]),
    linkRels: new Set(["TOUCHES", "IMPLEMENTS"]),
  },
};

function eventMatchesScope(ev: GraphEvent, scope: ChangeScope): boolean {
  if (scope === "all") return true;
  const rule = SCOPE_RULES[scope];
  if (rule.ops.has(ev.op)) return true;
  const rel = typeof ev.payload.relation === "string" ? ev.payload.relation : "";
  return ev.op === "link_nodes" && rule.linkRels.has(rel);
}

interface ChangeLogFilter {
  since?: string;
  until?: string;
  since_seq?: number;
  actor?: string;
  exclude_seed?: boolean;
}

function matchesTimeWindow(ts: string, opts?: ChangeLogFilter): boolean {
  if (opts?.since && ts < opts.since) return false;
  if (opts?.until && ts > opts.until) return false;
  return true;
}

function matchesTimeAndSeq(ev: GraphEvent, opts?: ChangeLogFilter): boolean {
  if (!matchesTimeWindow(ev.ts, opts)) return false;
  return opts?.since_seq === undefined || ev.seq > opts.since_seq;
}

function matchesActorFilter(ev: GraphEvent, opts?: ChangeLogFilter): boolean {
  if (opts?.exclude_seed && ev.actor.startsWith("cli:seed")) return false;
  if (opts?.actor && !ev.actor.toLowerCase().includes(opts.actor.toLowerCase())) return false;
  return true;
}

function formatSupersedeTarget(p: Record<string, unknown>): string | null {
  if (p.new_action_id) return `${p.new_action_id} SUPERSEDES ${p.old_action_id}`;
  if (p.new_decision_id) return `${p.new_decision_id} SUPERSEDES ${p.old_decision_id}`;
  return null;
}

function formatChangeTarget(p: Record<string, unknown>): string {
  if (p.id !== undefined) return String(p.id);
  if (p.action_id !== undefined) return String(p.action_id);
  if (p.src && p.dst) return `${p.src} -[${p.relation}]-> ${p.dst}`;
  return formatSupersedeTarget(p) ?? "unknown";
}

function extractChangeSummary(p: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {};
  for (const k of SUMMARY_FIELDS) {
    if (p[k] !== undefined && p[k] !== "") summary[k] = p[k];
  }
  return summary;
}

function mapChangeLogEntry(ev: GraphEvent) {
  return {
    seq: ev.seq,
    ts: ev.ts,
    actor: ev.actor,
    op: ev.op,
    target: formatChangeTarget(ev.payload),
    rationale: ev.rationale,
    summary: extractChangeSummary(ev.payload),
  };
}

export async function getChangeLog(
  store: GraphStore,
  graph: string,
  opts?: ChangeLogFilter & {
    scope?: ChangeScope;
    limit?: number;
  },
): Promise<{
  graph: string;
  scope: ChangeScope;
  total_matched: number;
  entries: Array<{
    seq: number;
    ts: string;
    actor: string;
    op: string;
    target: string;
    rationale: string;
    summary: Record<string, unknown>;
  }>;
}> {
  GraphNameSchema.parse(graph);
  const scope: ChangeScope = opts?.scope ?? "all";
  const events = store.eventLog.readEvents(graph);

  const mapped = events
    .filter(
      (ev) =>
        eventMatchesScope(ev, scope) &&
        matchesTimeAndSeq(ev, opts) &&
        matchesActorFilter(ev, opts),
    )
    .map(mapChangeLogEntry);

  const limit = positiveLimitOrDefault(opts?.limit, 100);
  return {
    graph,
    scope,
    total_matched: mapped.length,
    entries: mapped.slice(-limit),
  };
}
