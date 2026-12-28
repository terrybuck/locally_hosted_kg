import { canonicalizeSnapshot, type CanonicalSnapshot } from "./events.js";
import { DEFAULT_GRAPH_KIND, GraphNameSchema, type GraphKind } from "./schema.js";
import type { GraphStore } from "./store.js";
import { extractPrimaryLabel, graphExists } from "./queries-helpers.js";

async function readGraphKind(store: GraphStore, graph: string): Promise<GraphKind> {
  return typeof store.getDbGraphKind === "function"
    ? store.getDbGraphKind(graph)
    : DEFAULT_GRAPH_KIND;
}

export interface AuditReport {
  graph: string;
  healthy: boolean;
  counts: {
    orphan_actions_without_phase: number;
    multi_phase_actions: number;
    deadlocked_actions: number;
    stale_in_progress: number;
    completed_containers_still_open: number;
    pending_decisions: number;
    pending_supersedes: number;
    open_blocking_findings: number;
    open_actions_on_failing_gates: number;
    accepted_decisions_without_impl: number;
    done_actions_missing_evidence: number;
  };
  orphan_actions_without_phase: Array<{ id: string; title: string; kind: string }>;
  multi_phase_actions: Array<{ id: string; title: string; phases: string[] }>;
  deadlocked_actions: Array<{ action_id: string; action_title: string; dep_id: string; dep_status: string }>;
  stale_in_progress: Array<{ id: string; title: string; updated_at: string }>;
  completed_containers_still_open: Array<{ id: string; title: string; total_children: number }>;
  pending_decisions: Array<{ id: string; title: string; source_ref: string }>;
  pending_supersedes: Array<{ new_id: string; new_title: string; old_id: string; old_title: string; rationale: string }>;
  open_blocking_findings: Array<{ id: string; title: string; target_id: string }>;
  open_actions_on_failing_gates: Array<{ action_id: string; action_title: string; artifact_id: string; path: string }>;
  accepted_decisions_without_impl: Array<{ id: string; title: string }>;
  done_actions_missing_evidence: Array<{ id: string; title: string }>;
}

export async function listGraphs(
  store: GraphStore,
): Promise<Array<{ graph: string; kind: GraphKind; log_events: number; db_last_seq: number; in_sync: boolean }>> {
  const logDirs = store.eventLog.listGraphDirs();
  const dbGraphs = await store.db.list();
  const all = Array.from(new Set([...logDirs, ...dbGraphs])).sort();
  const out = [];
  for (const graph of all) {
    if (!GraphNameSchema.safeParse(graph).success) continue;
    const logEvents = store.eventLog.getLastSeq(graph);
    const dbSeq = await store.getDbLastSeq(graph);
    const kind = await readGraphKind(store, graph);
    out.push({
      graph,
      kind,
      log_events: logEvents,
      db_last_seq: dbSeq,
      in_sync: logEvents === dbSeq,
    });
  }
  return out;
}

export async function getActionContext(
  store: GraphStore,
  graph: string,
  actionId: string,
): Promise<Record<string, unknown>> {
  const node = await store.getNodeInfo(graph, actionId);
  if (!node || node.label !== "Action") {
    throw new Error(`Action '${actionId}' not found in graph '${graph}'`);
  }

  const [parents, children, dependsOn, dependedBy, governedBy, implementsDecs, touches, findings, supersededBy] =
    await Promise.all([
      store.queryRows(
        graph,
        `MATCH (a:Action {id: $id})-[:PART_OF*1..6]->(p)
         RETURN DISTINCT p.id AS id, labels(p) AS labels, coalesce(p.title, p.name) AS title, p.status AS status`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (c:Action)-[:PART_OF]->(a:Action {id: $id})
         RETURN c.id AS id, c.title AS title, c.kind AS kind, c.status AS status, c.priority AS priority`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (a:Action {id: $id})-[r:DEPENDS_ON]->(d)
         RETURN d.id AS id, labels(d) AS labels, d.title AS title, d.status AS status, r.reason AS reason`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (u:Action)-[r:DEPENDS_ON]->(a:Action {id: $id})
         RETURN u.id AS id, u.title AS title, u.status AS status, r.reason AS reason`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (a:Action {id: $id})-[r:GOVERNED_BY]->(g)
         RETURN g.id AS id, labels(g) AS labels, g.title AS title, g.status AS status,
                coalesce(g.rule, g.rationale) AS rule_or_rationale, r.note AS note`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (a:Action {id: $id})-[r:IMPLEMENTS]->(d:Decision)
         RETURN d.id AS id, d.title AS title, d.status AS status, r.evidence AS evidence`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (a:Action {id: $id})-[r:TOUCHES]->(art:Artifact)
         RETURN art.id AS id, art.path AS path, art.kind AS kind, art.gate_status AS gate_status, r.intent AS intent`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (f:Finding)-[:DISCOVERED_IN]->(a:Action {id: $id})
         RETURN f.id AS id, f.title AS title, f.kind AS kind, f.blocking AS blocking,
                f.resolved AS resolved, f.summary AS summary`,
        { id: actionId },
        true,
      ),
      store.queryRows(
        graph,
        `MATCH (n:Action)-[r:SUPERSEDES]->(a:Action {id: $id})
         RETURN n.id AS id, n.title AS title, r.rationale AS rationale, r.effective_at AS effective_at`,
        { id: actionId },
        true,
      ),
    ]);

  return {
    graph,
    action: node.props,
    parents,
    children,
    depends_on: dependsOn,
    unlocks: dependedBy,
    governed_by: governedBy,
    implements: implementsDecs,
    touches,
    findings,
    superseded_by: supersededBy,
  };
}

export async function getPendingDecisions(
  store: GraphStore,
  graph: string,
): Promise<{
  graph: string;
  proposed_decisions: Array<Record<string, unknown>>;
  proposed_supersedes: Array<Record<string, unknown>>;
}> {
  if (!(await graphExists(store, graph))) {
    return { graph, proposed_decisions: [], proposed_supersedes: [] };
  }
  const [proposedDecisions, proposedSupersedes] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (d:Decision {status: 'proposed'})
       RETURN d.id AS id, d.title AS title, d.rationale AS rationale,
              d.alternatives AS alternatives, d.source_ref AS source_ref, d.created_at AS created_at
       ORDER BY d.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (n:Decision)-[r:SUPERSEDES]->(o:Decision)
       WHERE r.approval_state = 'proposed'
       RETURN n.id AS new_id, n.title AS new_title, o.id AS old_id, o.title AS old_title,
              r.rationale AS rationale, r.created_at AS created_at
       ORDER BY n.id`,
      undefined,
      true,
    ),
  ]);

  return {
    graph,
    proposed_decisions: proposedDecisions,
    proposed_supersedes: proposedSupersedes,
  };
}

function buildRelFilter(edgeTypes?: string[]): string {
  if (!edgeTypes || edgeTypes.length === 0) return "";
  const safe = edgeTypes.filter((e) => /^[A-Z_]+$/.test(e));
  return safe.length > 0 ? `:${safe.join("|")}` : "";
}

export async function getSubgraph(
  store: GraphStore,
  graph: string,
  rootId: string,
  depth = 2,
  edgeTypes?: string[],
): Promise<Record<string, unknown>> {
  const clampedDepth = Math.max(1, Math.min(4, Math.floor(depth)));
  const relFilter = buildRelFilter(edgeTypes);

  const nodeRows = await store.queryRows(
    graph,
    `MATCH (root {id: $root_id})-[${relFilter}*0..${clampedDepth}]-(n)
     WHERE NOT n:_Meta
     RETURN DISTINCT n.id AS id, labels(n) AS labels, properties(n) AS props`,
    { root_id: rootId },
    true,
  );

  const ids = nodeRows.map((r) => String(r.id));
  if (ids.length === 0) {
    return { graph, root_id: rootId, nodes: [], edges: [] };
  }

  const edgeRows = await store.queryRows(
    graph,
    `MATCH (a)-[r${relFilter}]->(b)
     WHERE a.id IN $ids AND b.id IN $ids
     RETURN a.id AS src, type(r) AS type, b.id AS dst, properties(r) AS props`,
    { ids },
    true,
  );

  return {
    graph,
    root_id: rootId,
    depth: clampedDepth,
    nodes: nodeRows.map((r) => ({
      id: r.id,
      label: extractPrimaryLabel(r.labels),
      props: r.props,
    })),
    edges: edgeRows,
  };
}

function emptyAuditReport(graph: string): AuditReport {
  return {
    graph,
    healthy: true,
    counts: {
      orphan_actions_without_phase: 0,
      multi_phase_actions: 0,
      deadlocked_actions: 0,
      stale_in_progress: 0,
      completed_containers_still_open: 0,
      pending_decisions: 0,
      pending_supersedes: 0,
      open_blocking_findings: 0,
      open_actions_on_failing_gates: 0,
      accepted_decisions_without_impl: 0,
      done_actions_missing_evidence: 0,
    },
    orphan_actions_without_phase: [],
    multi_phase_actions: [],
    deadlocked_actions: [],
    stale_in_progress: [],
    completed_containers_still_open: [],
    pending_decisions: [],
    pending_supersedes: [],
    open_blocking_findings: [],
    open_actions_on_failing_gates: [],
    accepted_decisions_without_impl: [],
    done_actions_missing_evidence: [],
  };
}

function isAuditHealthy(counts: AuditReport["counts"]): boolean {
  const critical = [
    counts.orphan_actions_without_phase,
    counts.multi_phase_actions,
    counts.deadlocked_actions,
    counts.open_blocking_findings,
    counts.done_actions_missing_evidence,
  ];
  return critical.every((n) => n === 0);
}

export async function auditGraph(
  store: GraphStore,
  graph: string,
  opts?: { stale_days?: number },
): Promise<AuditReport> {
  if (!(await graphExists(store, graph))) {
    return emptyAuditReport(graph);
  }

  const staleDays = opts?.stale_days ?? 7;
  const staleCutoffIso = new Date(Date.now() - staleDays * 86_400_000).toISOString();

  const [
    orphans,
    multiPhase,
    deadlocked,
    staleInProgress,
    completedContainers,
    pendingDecs,
    pendingSup,
    blockingFindings,
    failingGateActions,
    unimplementedDecs,
    doneNoEvidence,
  ] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (a:Action)
       WHERE a.status IN ['open', 'in_progress']
       OPTIONAL MATCH (a)-[:PART_OF*1..6]->(ph:Phase)
       WITH a, count(DISTINCT ph) AS ph_cnt
       WHERE ph_cnt = 0
       RETURN a.id AS id, a.title AS title, a.kind AS kind
       ORDER BY a.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Action)-[:PART_OF*1..6]->(ph:Phase)
       WHERE a.status IN ['open', 'in_progress']
       WITH a, collect(DISTINCT ph.id) AS phases
       WHERE size(phases) > 1
       RETURN a.id AS id, a.title AS title, phases
       ORDER BY a.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Action)-[:DEPENDS_ON]->(d)
       WHERE a.status IN ['open', 'in_progress']
         AND d.status IN ['obsolete', 'rejected', 'deferred', 'superseded']
       RETURN a.id AS action_id, a.title AS action_title, d.id AS dep_id, d.status AS dep_status
       ORDER BY a.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Action {status: 'in_progress'})
       WHERE coalesce(a.updated_at, a.created_at, '') < $cutoff
       RETURN a.id AS id, a.title AS title, coalesce(a.updated_at, a.created_at, '') AS updated_at
       ORDER BY a.id`,
      { cutoff: staleCutoffIso },
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (ch:Action)-[:PART_OF]->(ws:Action)
       WHERE ws.status = 'open'
       WITH ws, count(DISTINCT ch) AS total_children,
            sum(CASE WHEN ch.status IN ['open', 'in_progress'] THEN 1 ELSE 0 END) AS active_children
       WHERE total_children > 0 AND active_children = 0
       RETURN ws.id AS id, ws.title AS title, total_children
       ORDER BY ws.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (d:Decision {status: 'proposed'})
       RETURN d.id AS id, d.title AS title, coalesce(d.source_ref, '') AS source_ref
       ORDER BY d.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (n:Decision)-[r:SUPERSEDES]->(o:Decision)
       WHERE r.approval_state = 'proposed'
       RETURN n.id AS new_id, n.title AS new_title, o.id AS old_id, o.title AS old_title, coalesce(r.rationale, '') AS rationale`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (f:Finding)-[:DISCOVERED_IN]->(t)
       WHERE f.blocking = true AND f.resolved = false
       RETURN f.id AS id, f.title AS title, t.id AS target_id
       ORDER BY f.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Action)-[:TOUCHES]->(art:Artifact)
       WHERE a.status IN ['open', 'in_progress'] AND art.gate_status = 'fail'
       RETURN a.id AS action_id, a.title AS action_title, art.id AS artifact_id, art.path AS path
       ORDER BY a.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (d:Decision {status: 'accepted'})
       OPTIONAL MATCH (x)-[:IMPLEMENTS|GOVERNED_BY]->(d)
       WITH d, count(x) AS refs
       WHERE refs = 0
       RETURN d.id AS id, d.title AS title
       ORDER BY d.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Action {status: 'done'})
       WHERE a.evidence IS NULL OR trim(a.evidence) = ''
       RETURN a.id AS id, a.title AS title
       ORDER BY a.id`,
      undefined,
      true,
    ),
  ]);

  const counts = {
    orphan_actions_without_phase: orphans.length,
    multi_phase_actions: multiPhase.length,
    deadlocked_actions: deadlocked.length,
    stale_in_progress: staleInProgress.length,
    completed_containers_still_open: completedContainers.length,
    pending_decisions: pendingDecs.length,
    pending_supersedes: pendingSup.length,
    open_blocking_findings: blockingFindings.length,
    open_actions_on_failing_gates: failingGateActions.length,
    accepted_decisions_without_impl: unimplementedDecs.length,
    done_actions_missing_evidence: doneNoEvidence.length,
  };

  return {
    graph,
    healthy: isAuditHealthy(counts),
    counts,
    orphan_actions_without_phase: orphans as AuditReport["orphan_actions_without_phase"],
    multi_phase_actions: multiPhase as AuditReport["multi_phase_actions"],
    deadlocked_actions: deadlocked as AuditReport["deadlocked_actions"],
    stale_in_progress: staleInProgress as AuditReport["stale_in_progress"],
    completed_containers_still_open: completedContainers as AuditReport["completed_containers_still_open"],
    pending_decisions: pendingDecs as AuditReport["pending_decisions"],
    pending_supersedes: pendingSup as AuditReport["pending_supersedes"],
    open_blocking_findings: blockingFindings as AuditReport["open_blocking_findings"],
    open_actions_on_failing_gates: failingGateActions as AuditReport["open_actions_on_failing_gates"],
    accepted_decisions_without_impl: unimplementedDecs as AuditReport["accepted_decisions_without_impl"],
    done_actions_missing_evidence: doneNoEvidence as AuditReport["done_actions_missing_evidence"],
  };
}

export async function exportCanonicalSnapshot(
  store: GraphStore,
  graph: string,
): Promise<CanonicalSnapshot> {
  GraphNameSchema.parse(graph);
  const lastSeq = await store.getDbLastSeq(graph);
  const kind = await readGraphKind(store, graph);
  if (!(await graphExists(store, graph))) {
    return canonicalizeSnapshot({
      graph,
      kind,
      last_seq: 0,
      generated_at: new Date().toISOString(),
      counts: { nodes: 0, edges: 0 },
      nodes: [],
      edges: [],
    });
  }

  const [nodeRows, edgeRows] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (n) WHERE NOT n:_Meta RETURN n.id AS id, labels(n) AS labels, properties(n) AS props`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a)-[r]->(b) WHERE NOT a:_Meta AND NOT b:_Meta
       RETURN a.id AS src, type(r) AS type, b.id AS dst, properties(r) AS props`,
      undefined,
      true,
    ),
  ]);

  return canonicalizeSnapshot({
    graph,
    kind,
    last_seq: lastSeq,
    generated_at: new Date().toISOString(),
    counts: { nodes: nodeRows.length, edges: edgeRows.length },
    nodes: nodeRows.map((r) => ({
      id: String(r.id),
      label: extractPrimaryLabel(r.labels),
      props: (r.props ?? {}) as Record<string, unknown>,
    })),
    edges: edgeRows.map((r) => ({
      src: String(r.src),
      type: String(r.type),
      dst: String(r.dst),
      props: (r.props ?? {}) as Record<string, unknown>,
    })),
  });
}
