import type { QueryParams } from "falkordb/dist/src/types/query-options.js";
import { assertReadOnlyCypher } from "./guardrails.js";
import { GraphNameSchema, type ExportViewType } from "./schema.js";
import type { GraphStore } from "./store.js";
import {
  auditGraph,
  exportCanonicalSnapshot,
  getActionContext,
  getPendingDecisions,
  getSubgraph,
  listGraphs,
  type AuditReport,
} from "./queries-audit.js";
import {
  getFrontier,
  type BlockerInfo,
  type FrontierAction,
  type FrontierResult,
} from "./queries-frontier.js";
import { getPlanTree, searchNodes } from "./queries-plan.js";
import { getChangeLog, type ChangeScope } from "./queries-changelog.js";
import { getDecisionHistory } from "./queries-decision-history.js";
import {
  getNodeHistory,
  type FieldChange,
  type NodeHistoryEntry,
} from "./queries-node-history.js";
import {
  getNodeIndex,
  hydrateNodes,
  type HydrateNodesOptions,
  type HydratedGraphResult,
  type NodeIndexItem,
  type NodeIndexResult,
} from "./queries-retriever.js";
import {
  computeRoadmapOrder,
  getRoadmap,
  resolveRoadmapPlacement,
  type RoadmapDepEdge,
  type RoadmapPlacementOptions,
  type RoadmapResult,
} from "./queries-roadmap.js";

export {
  auditGraph,
  computeRoadmapOrder,
  exportCanonicalSnapshot,
  getActionContext,
  getChangeLog,
  getDecisionHistory,
  getFrontier,
  getNodeHistory,
  getNodeIndex,
  getPendingDecisions,
  getPlanTree,
  getRoadmap,
  getSubgraph,
  hydrateNodes,
  listGraphs,
  resolveRoadmapPlacement,
  searchNodes,
  type AuditReport,
  type BlockerInfo,
  type ChangeScope,
  type FieldChange,
  type FrontierAction,
  type FrontierResult,
  type HydrateNodesOptions,
  type HydratedGraphResult,
  type NodeHistoryEntry,
  type NodeIndexItem,
  type NodeIndexResult,
  type RoadmapDepEdge,
  type RoadmapPlacementOptions,
  type RoadmapResult,
};

type ViewExporter = (
  store: GraphStore,
  graph: string,
  generatedAt: string,
) => Promise<Record<string, unknown>>;

async function exportMvpRoadmapView(
  store: GraphStore,
  graph: string,
  generatedAt: string,
): Promise<Record<string, unknown>> {
  const [frontier, tree, constraints, pending] = await Promise.all([
    getFrontier(store, graph, { phase: "phase:mvp" }),
    getPlanTree(store, graph, { phase: "phase:mvp", include_done: true }),
    store.queryRows(
      graph,
      `MATCH (c:Constraint {status: 'active'}) RETURN c.id AS id, c.title AS title, c.rule AS rule, c.severity AS severity ORDER BY c.id`,
      undefined,
      true,
    ),
    getPendingDecisions(store, graph),
  ]);
  return { graph, view: "mvp_roadmap", generated_at: generatedAt, frontier, tree, constraints, pending };
}

async function exportCriticalPathView(
  store: GraphStore,
  graph: string,
  generatedAt: string,
): Promise<Record<string, unknown>> {
  const [frontier, depEdges] = await Promise.all([
    getFrontier(store, graph),
    store.queryRows(
      graph,
      `MATCH (a:Action)-[r:DEPENDS_ON]->(b)
       RETURN a.id AS src, a.title AS src_title, a.status AS src_status,
              b.id AS dst, b.title AS dst_title, b.status AS dst_status, r.reason AS reason`,
      undefined,
      true,
    ),
  ]);
  return { graph, view: "critical_path", generated_at: generatedAt, frontier, dependency_edges: depEdges };
}

async function exportDecisionsView(
  store: GraphStore,
  graph: string,
  generatedAt: string,
): Promise<Record<string, unknown>> {
  const [decisions, supersedes, constraints] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (d:Decision)
       RETURN d.id AS id, d.title AS title, d.status AS status,
              d.source_ref AS source_ref, d.valid_from AS valid_from, d.valid_to AS valid_to
       ORDER BY d.status, d.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Decision)-[r:SUPERSEDES]->(b:Decision)
       RETURN a.id AS new_id, a.title AS new_title, b.id AS old_id, b.title AS old_title,
              r.approval_state AS approval_state, r.rationale AS rationale`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (c:Constraint) RETURN c.id AS id, c.title AS title, c.rule AS rule, c.severity AS severity, c.status AS status ORDER BY c.id`,
      undefined,
      true,
    ),
  ]);
  return { graph, view: "decisions", generated_at: generatedAt, decisions, supersedes, constraints };
}

async function exportTechDebtView(
  store: GraphStore,
  graph: string,
  generatedAt: string,
): Promise<Record<string, unknown>> {
  const [debtActions, findings, gates] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (a:Action)
       WHERE a.kind IN ['gate_fix', 'tech_debt', 'bug'] AND a.status IN ['open', 'in_progress']
       OPTIONAL MATCH (a)-[:TOUCHES]->(art:Artifact)
       RETURN a.id AS id, a.title AS title, a.kind AS kind, a.priority AS priority,
              a.status AS status, a.origin AS origin, collect(DISTINCT art.path) AS artifacts
       ORDER BY a.priority, a.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (f:Finding)-[:DISCOVERED_IN]->(t)
       RETURN f.id AS id, f.title AS title, f.kind AS kind, f.blocking AS blocking,
              f.resolved AS resolved, f.summary AS summary, t.id AS target_id
       ORDER BY f.blocking DESC, f.id`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (art:Artifact {kind: 'gate'})
       RETURN art.id AS id, art.path AS path, art.gate_status AS gate_status, art.summary AS summary
       ORDER BY art.id`,
      undefined,
      true,
    ),
  ]);
  return { graph, view: "tech_debt", generated_at: generatedAt, debt_actions: debtActions, findings, gates };
}

async function exportHistoryView(
  store: GraphStore,
  graph: string,
  generatedAt: string,
): Promise<Record<string, unknown>> {
  const [decisionHistory, changeLog] = await Promise.all([
    getDecisionHistory(store, graph),
    getChangeLog(store, graph, { scope: "all", limit: 250 }),
  ]);
  return {
    graph,
    view: "history",
    generated_at: generatedAt,
    decision_history: decisionHistory,
    change_log: changeLog,
  };
}

async function exportFullView(
  store: GraphStore,
  graph: string,
  generatedAt: string,
): Promise<Record<string, unknown>> {
  const [frontier, decisionsView, techDebt, audit, depEdges, lastSeq, countsRows] =
    await Promise.all([
      getFrontier(store, graph),
      exportDecisionsView(store, graph, generatedAt),
      exportTechDebtView(store, graph, generatedAt),
      auditGraph(store, graph),
      store.queryRows(
        graph,
        `MATCH (a:Action)-[r:DEPENDS_ON]->(b)
         RETURN a.id AS src, b.id AS dst, coalesce(r.reason, '') AS reason
         ORDER BY a.id, b.id`,
        undefined,
        true,
      ),
      store.getDbLastSeq(graph),
      Promise.all([
        store.queryRows(graph, "MATCH (n) WHERE NOT n:_Meta RETURN count(n) AS cnt", undefined, true),
        store.queryRows(
          graph,
          "MATCH (a)-[r]->(b) WHERE NOT a:_Meta AND NOT b:_Meta RETURN count(r) AS cnt",
          undefined,
          true,
        ),
      ]),
    ]);
  return {
    graph,
    view: "full",
    generated_at: generatedAt,
    last_seq: lastSeq,
    counts: {
      nodes: Number(countsRows[0][0]?.cnt ?? 0),
      edges: Number(countsRows[1][0]?.cnt ?? 0),
    },
    frontier,
    decisions: decisionsView.decisions,
    supersedes: decisionsView.supersedes,
    constraints: decisionsView.constraints,
    findings: techDebt.findings,
    gates: techDebt.gates,
    audit,
    dependency_edges: depEdges,
  };
}

const VIEW_EXPORTERS: Record<ExportViewType, ViewExporter> = {
  mvp_roadmap: exportMvpRoadmapView,
  critical_path: exportCriticalPathView,
  decisions: exportDecisionsView,
  tech_debt: exportTechDebtView,
  history: exportHistoryView,
  full: exportFullView,
};

export function exportView(
  store: GraphStore,
  graph: string,
  view: ExportViewType,
): Promise<Record<string, unknown>> {
  return VIEW_EXPORTERS[view](store, graph, new Date().toISOString());
}

export async function cypherRead(
  store: GraphStore,
  graph: string,
  query: string,
  params?: QueryParams,
): Promise<{ graph: string; row_count: number; rows: Array<Record<string, unknown>> }> {
  GraphNameSchema.parse(graph);
  assertReadOnlyCypher(query);
  const rows = await store.queryRows(graph, query, params, true);
  return {
    graph,
    row_count: rows.length,
    rows,
  };
}
