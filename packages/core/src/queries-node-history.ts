import { GraphNameSchema, type GraphEvent } from "./schema.js";
import type { GraphStore } from "./store.js";
import { positiveLimitOrUndefined } from "./queries-helpers.js";

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface NodeHistoryEntry {
  seq: number;
  ts: string;
  actor: string;
  op: string;
  role: "subject" | "superseded_by" | "supersedes" | "edge_src" | "edge_dst" | "finding_target";
  rationale: string;
  changes?: FieldChange[];
  detail?: Record<string, unknown>;
}

const TRACKED_NODE_FIELDS = [
  "title",
  "name",
  "kind",
  "status",
  "priority",
  "description",
  "acceptance_criteria",
  "rationale",
  "alternatives",
  "rule",
  "severity",
  "evidence",
  "gate_status",
  "summary",
  "blocking",
  "resolved",
  "resolution",
  "approval_note",
] as const;

const SUPERSEDE_OPS = new Set(["supersede_action", "propose_decision_supersede"]);

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function summarizeSupersedeRole(ev: GraphEvent, nodeId: string): NodeHistoryEntry["role"] | null {
  const p = ev.payload;
  const oldId = ev.op === "supersede_action" ? p.old_action_id : p.old_decision_id;
  const newId = ev.op === "supersede_action" ? p.new_action_id : p.new_decision_id;
  if (oldId === nodeId) return "superseded_by";
  if (newId === nodeId) return "supersedes";
  return null;
}

function summarizeLinkNodeRole(p: Record<string, unknown>, nodeId: string): NodeHistoryEntry["role"] | null {
  if (p.src === nodeId) return "edge_src";
  if (p.dst === nodeId) return "edge_dst";
  return null;
}

function isParentTargetEdge(ev: GraphEvent, nodeId: string): boolean {
  const p = ev.payload;
  if (ev.op === "reparent_action") return p.new_parent_id === nodeId;
  if (ev.op === "upsert_action") return p.phase_id === nodeId || p.parent_id === nodeId;
  return false;
}

function summarizeEdgeRole(ev: GraphEvent, nodeId: string): NodeHistoryEntry["role"] | null {
  if (ev.op === "link_nodes") return summarizeLinkNodeRole(ev.payload, nodeId);
  return isParentTargetEdge(ev, nodeId) ? "edge_dst" : null;
}

function summarizeDirectRole(ev: GraphEvent, nodeId: string): NodeHistoryEntry["role"] | null {
  const p = ev.payload;
  if (p.id === nodeId || p.action_id === nodeId) return "subject";
  if (SUPERSEDE_OPS.has(ev.op)) return summarizeSupersedeRole(ev, nodeId);
  return ev.op === "record_finding" && p.target_id === nodeId ? "finding_target" : null;
}

function summarizeEventRole(
  ev: GraphEvent,
  nodeId: string,
  includeEdges: boolean,
): NodeHistoryEntry["role"] | null {
  const direct = summarizeDirectRole(ev, nodeId);
  if (direct) return direct;
  return includeEdges ? summarizeEdgeRole(ev, nodeId) : null;
}

function extractTrackedPayloadFields(p: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const f of TRACKED_NODE_FIELDS) {
    if (p[f] !== undefined) next[f] = p[f];
  }
  return next;
}

function extractSubjectFields(ev: GraphEvent): Record<string, unknown> {
  const p = ev.payload;
  if (ev.op === "approve_decision") {
    return { status: p.decision, ...(p.note !== undefined ? { approval_note: p.note } : {}) };
  }
  if (ev.op === "resolve_finding") {
    return { status: "resolved", resolved: true, resolution: p.resolution };
  }
  return extractTrackedPayloadFields(p);
}

function applySubjectChanges(
  entry: NodeHistoryEntry,
  ev: GraphEvent,
  trackedState: Record<string, unknown>,
): void {
  const p = ev.payload;
  if (ev.op === "reparent_action") {
    entry.detail = {
      new_parent_id: p.new_parent_id,
      remove_old_phase_links: p.remove_old_phase_links,
      remove_old_action_parents: p.remove_old_action_parents,
    };
    return;
  }
  const changes: FieldChange[] = [];
  for (const [field, after] of Object.entries(extractSubjectFields(ev))) {
    const before = trackedState[field];
    if (!valuesEqual(before, after)) {
      changes.push({ field, before: before ?? null, after });
      trackedState[field] = after;
    }
  }
  if (changes.length > 0) entry.changes = changes;
}

function buildLinkDetail(p: Record<string, unknown>): Record<string, unknown> {
  const detail: Record<string, unknown> = {
    src: p.src,
    relation: p.relation,
    dst: p.dst,
  };
  for (const key of ["reason", "note", "intent"] as const) {
    if (p[key]) detail[key] = p[key];
  }
  return detail;
}

function populateEdgeDetail(entry: NodeHistoryEntry, ev: GraphEvent): void {
  const p = ev.payload;
  if (ev.op === "link_nodes") {
    entry.detail = buildLinkDetail(p);
  } else if (ev.op === "reparent_action") {
    entry.detail = { child_action_id: p.action_id, relation: "PART_OF" };
  } else if (ev.op === "upsert_action") {
    entry.detail = { child_action_id: p.id, title: p.title, relation: "PART_OF" };
  }
}

function populateSupersededByEntry(
  entry: NodeHistoryEntry,
  ev: GraphEvent,
  trackedState: Record<string, unknown>,
): void {
  const p = ev.payload;
  if (ev.op === "supersede_action") {
    entry.changes = [{ field: "status", before: trackedState.status ?? null, after: "obsolete" }];
    trackedState.status = "obsolete";
    entry.detail = { superseded_by: p.new_action_id };
  } else {
    entry.detail = { proposed_superseded_by: p.new_decision_id };
  }
}

function populateNonSubjectEntry(
  entry: NodeHistoryEntry,
  ev: GraphEvent,
  trackedState: Record<string, unknown>,
): void {
  const p = ev.payload;
  if (entry.role === "superseded_by") {
    populateSupersededByEntry(entry, ev, trackedState);
  } else if (entry.role === "supersedes") {
    entry.detail = { supersedes: p.old_action_id ?? p.old_decision_id };
  } else if (entry.role === "finding_target") {
    entry.detail = { finding_id: p.id, title: p.title, kind: p.kind, blocking: p.blocking };
  } else {
    populateEdgeDetail(entry, ev);
  }
}

function buildNodeTimeline(
  allEvents: GraphEvent[],
  nodeId: string,
  includeEdges: boolean,
): NodeHistoryEntry[] {
  const trackedState: Record<string, unknown> = {};
  const timeline: NodeHistoryEntry[] = [];
  for (const ev of allEvents) {
    const role = summarizeEventRole(ev, nodeId, includeEdges);
    if (!role) continue;
    const entry: NodeHistoryEntry = {
      seq: ev.seq,
      ts: ev.ts,
      actor: ev.actor,
      op: ev.op,
      role,
      rationale: ev.rationale,
    };
    if (role === "subject") {
      applySubjectChanges(entry, ev, trackedState);
    } else {
      populateNonSubjectEntry(entry, ev, trackedState);
    }
    timeline.push(entry);
  }
  return timeline;
}

function appendDecisionSupersededMarkers(
  timeline: NodeHistoryEntry[],
  allEvents: GraphEvent[],
  supersededByRows: Array<Record<string, unknown>>,
): void {
  const supersedingIds = new Set(supersededByRows.map((r) => String(r.id)));
  for (const ev of allEvents) {
    const isAcceptedSuperseder =
      ev.op === "approve_decision" &&
      ev.payload.decision === "accepted" &&
      supersedingIds.has(String(ev.payload.id));
    if (!isAcceptedSuperseder) continue;
    timeline.push({
      seq: ev.seq,
      ts: ev.ts,
      actor: ev.actor,
      op: "decision_superseded",
      role: "superseded_by",
      rationale: ev.rationale,
      changes: [{ field: "status", before: "accepted", after: "superseded" }],
      detail: { superseded_by: ev.payload.id },
    });
  }
  timeline.sort((a, b) => a.seq - b.seq);
}

async function fetchSupersessionLineage(
  store: GraphStore,
  graph: string,
  nodeId: string,
): Promise<[Array<Record<string, unknown>>, Array<Record<string, unknown>>]> {
  return Promise.all([
    store.queryRows(
      graph,
      `MATCH (n {id: $id})-[r:SUPERSEDES*1..10]->(old)
       RETURN DISTINCT old.id AS id, old.title AS title, old.status AS status, old.valid_to AS valid_to`,
      { id: nodeId },
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (newer)-[r:SUPERSEDES*1..10]->(n {id: $id})
       RETURN DISTINCT newer.id AS id, newer.title AS title, newer.status AS status`,
      { id: nodeId },
      true,
    ),
  ]);
}

function tailSlice<T>(items: T[], limit?: number): T[] {
  const positive = positiveLimitOrUndefined(limit);
  return positive !== undefined ? items.slice(-positive) : items;
}

export async function getNodeHistory(
  store: GraphStore,
  graph: string,
  nodeId: string,
  opts?: { limit?: number; include_edges?: boolean },
): Promise<{
  graph: string;
  node_id: string;
  current: { label: string; props: Record<string, unknown> } | null;
  lineage: {
    supersedes: Array<Record<string, unknown>>;
    superseded_by: Array<Record<string, unknown>>;
  };
  event_count: number;
  timeline: NodeHistoryEntry[];
}> {
  GraphNameSchema.parse(graph);
  const current = await store.getNodeInfo(graph, nodeId);
  const [supersedesRows, supersededByRows] = current
    ? await fetchSupersessionLineage(store, graph, nodeId)
    : [[], []];

  const allEvents = store.eventLog.readEvents(graph);
  const timeline = buildNodeTimeline(allEvents, nodeId, opts?.include_edges ?? true);
  if (supersededByRows.length > 0 && current?.label === "Decision") {
    appendDecisionSupersededMarkers(timeline, allEvents, supersededByRows);
  }

  return {
    graph,
    node_id: nodeId,
    current: current ? { label: current.label, props: current.props } : null,
    lineage: { supersedes: supersedesRows, superseded_by: supersededByRows },
    event_count: timeline.length,
    timeline: tailSlice(timeline, opts?.limit),
  };
}
