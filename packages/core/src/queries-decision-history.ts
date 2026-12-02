import { GraphNameSchema, type GraphEvent } from "./schema.js";
import type { GraphStore } from "./store.js";
import { graphExists } from "./queries-helpers.js";

const DECISION_EVENT_OPS = new Set(["propose_decision", "seed_decision", "approve_decision"]);

interface DecisionEdgeLink {
  id: string;
  title: string;
  approval_state: string;
  rationale: string;
}

interface DecisionEventItem {
  seq: number;
  ts: string;
  actor: string;
  op: string;
  rationale: string;
}

function appendToMapList<V>(map: Map<string, V[]>, key: string, item: V): void {
  const list = map.get(key) ?? [];
  list.push(item);
  map.set(key, list);
}

function indexDecisionSupersedes(supRows: Array<Record<string, unknown>>): {
  supersedesMap: Map<string, DecisionEdgeLink[]>;
  supersededByMap: Map<string, DecisionEdgeLink[]>;
} {
  const supersedesMap = new Map<string, DecisionEdgeLink[]>();
  const supersededByMap = new Map<string, DecisionEdgeLink[]>();
  for (const r of supRows) {
    const nid = String(r.new_id);
    const oid = String(r.old_id);
    const approval_state = String(r.approval_state);
    const rationale = String(r.rationale);
    appendToMapList(supersedesMap, nid, {
      id: oid,
      title: String(r.old_title ?? oid),
      approval_state,
      rationale,
    });
    appendToMapList(supersededByMap, oid, {
      id: nid,
      title: String(r.new_title ?? nid),
      approval_state,
      rationale,
    });
  }
  return { supersedesMap, supersededByMap };
}

function decisionIdsInEvent(ev: GraphEvent): string[] {
  const p = ev.payload;
  if (DECISION_EVENT_OPS.has(ev.op) && typeof p.id === "string") {
    return [p.id];
  }
  if (ev.op === "propose_decision_supersede") {
    return [p.new_decision_id, p.old_decision_id].filter((v): v is string => typeof v === "string");
  }
  return [];
}

function indexDecisionEvents(allEvents: GraphEvent[]): Map<string, DecisionEventItem[]> {
  const eventsByDec = new Map<string, DecisionEventItem[]>();
  for (const ev of allEvents) {
    for (const id of new Set(decisionIdsInEvent(ev))) {
      appendToMapList(eventsByDec, id, {
        seq: ev.seq,
        ts: ev.ts,
        actor: ev.actor,
        op: ev.op,
        rationale: ev.rationale,
      });
    }
  }
  return eventsByDec;
}

function toNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function mapListOrEmpty<V>(map: Map<string, V[]>, key: string): V[] {
  return map.get(key) ?? [];
}

function buildDecisionRecord(
  d: Record<string, unknown>,
  supersedesMap: Map<string, DecisionEdgeLink[]>,
  supersededByMap: Map<string, DecisionEdgeLink[]>,
  implMap: Map<string, string[]>,
  eventsByDec: Map<string, DecisionEventItem[]>,
) {
  const id = String(d.id);
  return {
    id,
    title: toNullableString(d.title) ?? id,
    status: toNullableString(d.status) ?? "proposed",
    source_ref: toNullableString(d.source_ref) ?? "",
    valid_from: toNullableString(d.valid_from),
    valid_to: toNullableString(d.valid_to),
    approved_by: toNullableString(d.approved_by),
    approved_at: toNullableString(d.approved_at),
    approval_note: toNullableString(d.approval_note),
    supersedes: mapListOrEmpty(supersedesMap, id),
    superseded_by: mapListOrEmpty(supersededByMap, id),
    implemented_by: mapListOrEmpty(implMap, id),
    events: mapListOrEmpty(eventsByDec, id),
  };
}

function countDecisionSummary(decisions: Array<{ status: string }>) {
  const summary = { total: decisions.length, accepted: 0, proposed: 0, deferred: 0, superseded: 0, rejected: 0 };
  for (const d of decisions) {
    if (d.status in summary) {
      (summary as Record<string, number>)[d.status]++;
    }
  }
  return summary;
}

export async function getDecisionHistory(
  store: GraphStore,
  graph: string,
): Promise<{
  graph: string;
  summary: {
    total: number;
    accepted: number;
    proposed: number;
    deferred: number;
    superseded: number;
    rejected: number;
  };
  decisions: Array<{
    id: string;
    title: string;
    status: string;
    source_ref: string;
    valid_from: string | null;
    valid_to: string | null;
    approved_by: string | null;
    approved_at: string | null;
    approval_note: string | null;
    supersedes: DecisionEdgeLink[];
    superseded_by: DecisionEdgeLink[];
    implemented_by: string[];
    events: DecisionEventItem[];
  }>;
}> {
  GraphNameSchema.parse(graph);
  if (!(await graphExists(store, graph))) {
    return {
      graph,
      summary: { total: 0, accepted: 0, proposed: 0, deferred: 0, superseded: 0, rejected: 0 },
      decisions: [],
    };
  }

  const [decRows, supRows, implRows] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (d:Decision)
       RETURN d.id AS id, d.title AS title, d.status AS status,
              coalesce(d.source_ref, '') AS source_ref,
              d.valid_from AS valid_from, d.valid_to AS valid_to,
              d.approved_by AS approved_by, d.approved_at AS approved_at,
              d.approval_note AS approval_note
       ORDER BY d.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (n:Decision)-[r:SUPERSEDES]->(o:Decision)
       RETURN n.id AS new_id, n.title AS new_title, o.id AS old_id, o.title AS old_title,
              coalesce(r.approval_state, 'accepted') AS approval_state,
              coalesce(r.rationale, '') AS rationale`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (x)-[:IMPLEMENTS|GOVERNED_BY]->(d:Decision)
       RETURN d.id AS dec_id, collect(DISTINCT x.id) AS refs`,
      undefined,
      true,
    ),
  ]);

  const { supersedesMap, supersededByMap } = indexDecisionSupersedes(supRows);
  const implMap = new Map<string, string[]>(
    implRows.map((r) => [String(r.dec_id), ((r.refs as string[]) ?? []).filter(Boolean).sort()]),
  );
  const eventsByDec = indexDecisionEvents(store.eventLog.readEvents(graph));
  const decisions = decRows.map((d) =>
    buildDecisionRecord(d, supersedesMap, supersededByMap, implMap, eventsByDec),
  );

  return { graph, summary: countDecisionSummary(decisions), decisions };
}
