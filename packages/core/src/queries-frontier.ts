import { GraphNameSchema } from "./schema.js";
import type { GraphStore } from "./store.js";
import {
  graphExists,
  positiveLimitOrUndefined,
  prioritySort,
  sliceIfLimited,
} from "./queries-helpers.js";

export interface BlockerInfo {
  id: string;
  kind: "dependency_action" | "dependency_decision" | "blocking_finding";
  title: string;
  status: string;
}

export interface FrontierAction {
  id: string;
  title: string;
  kind: string;
  priority: string;
  status: string;
  origin: string;
  phases: string[];
  parent_actions: string[];
  open_children_count: number;
  blockers: BlockerInfo[];
  unlocks_count: number;
  roadmap_order?: number;
  deadline?: string;
}

export interface FrontierResult {
  graph: string;
  summary: {
    ready: number;
    in_progress: number;
    blocked: number;
    containers: number;
    done: number;
    deferred: number;
    obsolete: number;
  };
  ready: FrontierAction[];
  in_progress: FrontierAction[];
  blocked: FrontierAction[];
  containers: FrontierAction[];
}

function appendBlocker(blockersMap: Map<string, BlockerInfo[]>, actionId: string, blocker: BlockerInfo): void {
  const list = blockersMap.get(actionId) ?? [];
  list.push(blocker);
  blockersMap.set(actionId, list);
}

function strOrFallback(value: unknown, fallback: string): string {
  return value === null || value === undefined ? fallback : String(value);
}

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? (value as string[]).filter(Boolean) : [];
}

function recordActionDependency(
  actionId: string,
  depId: string,
  depTitle: string,
  depStatus: string,
  blockersMap: Map<string, BlockerInfo[]>,
  unlocksMap: Map<string, number>,
): void {
  if (depStatus !== "done") {
    appendBlocker(blockersMap, actionId, {
      id: depId,
      kind: "dependency_action",
      title: depTitle,
      status: depStatus,
    });
  }
  unlocksMap.set(depId, (unlocksMap.get(depId) ?? 0) + 1);
}

function recordDependencyRow(
  row: Record<string, unknown>,
  blockersMap: Map<string, BlockerInfo[]>,
  unlocksMap: Map<string, number>,
): void {
  const actionId = String(row.action_id);
  const depId = String(row.dep_id);
  const depTitle = strOrFallback(row.dep_title, depId);
  const depStatus = strOrFallback(row.dep_status, "unknown");
  const depLabels = toStringArray(row.dep_labels);

  if (depLabels.includes("Action")) {
    recordActionDependency(actionId, depId, depTitle, depStatus, blockersMap, unlocksMap);
    return;
  }
  if (depLabels.includes("Decision") && depStatus !== "accepted") {
    appendBlocker(blockersMap, actionId, {
      id: depId,
      kind: "dependency_decision",
      title: depTitle,
      status: depStatus,
    });
  }
}

function indexDependenciesAndFindings(
  depRows: Array<Record<string, unknown>>,
  findingRows: Array<Record<string, unknown>>,
): { blockersMap: Map<string, BlockerInfo[]>; unlocksMap: Map<string, number> } {
  const unlocksMap = new Map<string, number>();
  const blockersMap = new Map<string, BlockerInfo[]>();

  for (const row of depRows) {
    recordDependencyRow(row, blockersMap, unlocksMap);
  }
  for (const row of findingRows) {
    appendBlocker(blockersMap, String(row.action_id), {
      id: String(row.finding_id),
      kind: "blocking_finding",
      title: strOrFallback(row.finding_title, String(row.finding_id)),
      status: strOrFallback(row.finding_status, "open"),
    });
  }
  return { blockersMap, unlocksMap };
}

interface FrontierBuckets {
  ready: FrontierAction[];
  inProgress: FrontierAction[];
  blocked: FrontierAction[];
  containers: FrontierAction[];
  done: number;
  deferred: number;
  obsolete: number;
}

function applyOptionalRoadmapFields(item: FrontierAction, row: Record<string, unknown>): void {
  if (typeof row.roadmap_order === "number" && Number.isFinite(row.roadmap_order)) {
    item.roadmap_order = row.roadmap_order;
  }
  if (typeof row.deadline === "string" && row.deadline.length > 0) {
    item.deadline = row.deadline;
  }
}

function toFrontierAction(
  row: Record<string, unknown>,
  phases: string[],
  kind: string,
  status: string,
  blockersMap: Map<string, BlockerInfo[]>,
  unlocksMap: Map<string, number>,
): FrontierAction {
  const id = String(row.id);
  const item: FrontierAction = {
    id,
    title: strOrFallback(row.title, id),
    kind,
    priority: strOrFallback(row.priority, "p2"),
    status,
    origin: strOrFallback(row.origin, "agent"),
    phases,
    parent_actions: toStringArray(row.parent_actions).sort(),
    open_children_count: Number(row.open_children_count ?? 0),
    blockers: blockersMap.get(id) ?? [],
    unlocks_count: unlocksMap.get(id) ?? 0,
  };
  applyOptionalRoadmapFields(item, row);
  return item;
}

function placeActiveFrontierAction(item: FrontierAction, buckets: FrontierBuckets): void {
  if (item.open_children_count > 0) {
    buckets.containers.push(item);
  } else if (item.status === "in_progress") {
    buckets.inProgress.push(item);
  } else if (item.blockers.length === 0) {
    buckets.ready.push(item);
  } else {
    buckets.blocked.push(item);
  }
}

function matchesFrontierFilter(
  phases: string[],
  kind: string,
  opts?: { phase?: string; kind?: string },
): boolean {
  if (opts?.phase && !phases.includes(opts.phase)) return false;
  if (opts?.kind && kind !== opts.kind) return false;
  return true;
}

function countTerminalStatus(
  status: string,
  supersededCount: number,
  buckets: FrontierBuckets,
): boolean {
  if (status === "done") {
    buckets.done++;
    return true;
  }
  if (status === "deferred") {
    buckets.deferred++;
    return true;
  }
  if (status === "obsolete" || supersededCount > 0) {
    buckets.obsolete++;
    return true;
  }
  return false;
}

function classifyFrontierRow(
  row: Record<string, unknown>,
  buckets: FrontierBuckets,
  blockersMap: Map<string, BlockerInfo[]>,
  unlocksMap: Map<string, number>,
  opts?: { phase?: string; kind?: string },
): void {
  const phases = toStringArray(row.phases).sort();
  const kind = strOrFallback(row.kind, "slice");
  if (!matchesFrontierFilter(phases, kind, opts)) return;

  const status = strOrFallback(row.status, "open");
  if (countTerminalStatus(status, Number(row.superseded_by_count ?? 0), buckets)) return;

  const item = toFrontierAction(row, phases, kind, status, blockersMap, unlocksMap);
  placeActiveFrontierAction(item, buckets);
}

function sortFrontierActions(a: FrontierAction, b: FrontierAction): number {
  return prioritySort(a, b) || b.unlocks_count - a.unlocks_count;
}

function emptyFrontierResult(graph: string): FrontierResult {
  return {
    graph,
    summary: { ready: 0, in_progress: 0, blocked: 0, containers: 0, done: 0, deferred: 0, obsolete: 0 },
    ready: [],
    in_progress: [],
    blocked: [],
    containers: [],
  };
}

export async function getFrontier(
  store: GraphStore,
  graph: string,
  opts?: { phase?: string; kind?: string; limit?: number },
): Promise<FrontierResult> {
  GraphNameSchema.parse(graph);
  if (!(await graphExists(store, graph))) {
    return emptyFrontierResult(graph);
  }

  // Separate WITH stages between OPTIONAL MATCH clauses to avoid FalkorDB's
  // adjacent collect(DISTINCT ...) column-aliasing bug.
  const [actionRows, depRows, findingRows] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (a:Action)
       OPTIONAL MATCH (a)-[:PART_OF*1..6]->(ph:Phase)
       WITH a, collect(DISTINCT ph.id) AS phases
       OPTIONAL MATCH (a)-[:PART_OF]->(pa:Action)
       WITH a, phases, collect(DISTINCT pa.id) AS parent_actions
       OPTIONAL MATCH (ch:Action)-[:PART_OF]->(a)
       WHERE ch.status IN ['open', 'in_progress']
       WITH a, phases, parent_actions, count(DISTINCT ch) AS open_children_count
       OPTIONAL MATCH (sup:Action)-[sr:SUPERSEDES]->(a)
       WHERE sr.approval_state = 'accepted'
       RETURN a.id AS id, a.title AS title, a.kind AS kind, a.priority AS priority,
              a.status AS status, a.origin AS origin,
              a.roadmap_order AS roadmap_order, a.deadline AS deadline,
              phases, parent_actions, open_children_count,
              count(DISTINCT sup) AS superseded_by_count`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Action)-[:DEPENDS_ON]->(d)
       RETURN a.id AS action_id, d.id AS dep_id, d.title AS dep_title,
              d.status AS dep_status, labels(d) AS dep_labels`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (f:Finding)-[:DISCOVERED_IN]->(a:Action)
       WHERE f.blocking = true AND f.resolved = false
       RETURN a.id AS action_id, f.id AS finding_id, f.title AS finding_title, f.status AS finding_status`,
      undefined,
      true,
    ),
  ]);

  const { blockersMap, unlocksMap } = indexDependenciesAndFindings(depRows, findingRows);
  const buckets: FrontierBuckets = {
    ready: [],
    inProgress: [],
    blocked: [],
    containers: [],
    done: 0,
    deferred: 0,
    obsolete: 0,
  };
  for (const row of actionRows) {
    classifyFrontierRow(row, buckets, blockersMap, unlocksMap, opts);
  }

  buckets.ready.sort(sortFrontierActions);
  buckets.inProgress.sort(sortFrontierActions);
  buckets.blocked.sort(sortFrontierActions);
  buckets.containers.sort(sortFrontierActions);

  const limit = positiveLimitOrUndefined(opts?.limit);
  return {
    graph,
    summary: {
      ready: buckets.ready.length,
      in_progress: buckets.inProgress.length,
      blocked: buckets.blocked.length,
      containers: buckets.containers.length,
      done: buckets.done,
      deferred: buckets.deferred,
      obsolete: buckets.obsolete,
    },
    ready: sliceIfLimited(buckets.ready, limit),
    in_progress: sliceIfLimited(buckets.inProgress, limit),
    blocked: sliceIfLimited(buckets.blocked, limit),
    containers: sliceIfLimited(buckets.containers, limit),
  };
}
