import { GraphNameSchema, type NodeLabel } from "./schema.js";
import type { GraphStore } from "./store.js";
import {
  extractPrimaryLabel,
  graphExists,
  positiveLimitOrDefault,
  prioritySort,
} from "./queries-helpers.js";

function rowContainsQuery(row: Record<string, unknown>, q: string): boolean {
  const fields = [row.id, row.title, row.origin, row.body];
  return fields.some((f) => String(f ?? "").toLowerCase().includes(q));
}

function matchesSearchFilter(
  row: Record<string, unknown>,
  status: string | undefined,
  q: string,
): boolean {
  if (status && String(row.status) !== status) return false;
  return !q || rowContainsQuery(row, q);
}

function formatSearchNode(row: Record<string, unknown>): {
  id: string;
  label: string;
  title: string;
  status: string;
  kind?: string;
  origin?: string;
} {
  return {
    id: String(row.id),
    label: extractPrimaryLabel(row.labels),
    title: String(row.title),
    status: String(row.status),
    ...(row.kind ? { kind: String(row.kind) } : {}),
    ...(row.origin ? { origin: String(row.origin) } : {}),
  };
}

export async function searchNodes(
  store: GraphStore,
  graph: string,
  opts: {
    query?: string;
    label?: NodeLabel;
    status?: string;
    limit?: number;
  },
): Promise<{
  graph: string;
  count: number;
  nodes: Array<{ id: string; label: string; title: string; status: string; kind?: string; origin?: string }>;
}> {
  GraphNameSchema.parse(graph);
  if (!(await graphExists(store, graph))) {
    return { graph, count: 0, nodes: [] };
  }
  const labelClause = opts.label ? `:${opts.label}` : "";
  const rows = await store.queryRows(
    graph,
    `MATCH (n${labelClause})
     WHERE NOT n:_Meta
     RETURN n.id AS id, labels(n) AS labels,
            coalesce(n.title, n.name, n.path, n.id) AS title,
            coalesce(n.status, '') AS status,
            coalesce(n.kind, '') AS kind,
            coalesce(n.origin, n.source_ref, '') AS origin,
            coalesce(n.description, n.rationale, n.rule, n.summary, '') AS body`,
    undefined,
    true,
  );

  const q = opts.query?.trim().toLowerCase() ?? "";
  const matched = rows
    .filter((r) => matchesSearchFilter(r, opts.status, q))
    .map(formatSearchNode)
    .sort((a, b) => a.id.localeCompare(b.id));

  const limit = positiveLimitOrDefault(opts.limit, 50);
  return {
    graph,
    count: matched.length,
    nodes: matched.slice(0, limit),
  };
}

function shouldIncludePlanAction(row: Record<string, unknown>, includeDone: boolean): boolean {
  if (includeDone) return true;
  const st = String(row.status ?? "open");
  return st !== "done" && st !== "obsolete";
}

function buildPlanActionNodes(
  actions: Array<Record<string, unknown>>,
): Map<string, Record<string, unknown>> {
  const actionById = new Map<string, Record<string, unknown>>();
  for (const a of actions) {
    actionById.set(String(a.id), {
      id: a.id,
      title: a.title,
      kind: a.kind,
      status: a.status,
      priority: a.priority,
      origin: a.origin,
      children: [] as Array<Record<string, unknown>>,
    });
  }
  return actionById;
}

function attachActionToTree(
  row: Record<string, unknown>,
  actionById: Map<string, Record<string, unknown>>,
  phaseIds: Set<string>,
  phaseRoots: Map<string, Array<Record<string, unknown>>>,
  unassigned: Array<Record<string, unknown>>,
): void {
  const node = actionById.get(String(row.id))!;
  const directParents = Array.isArray(row.direct_parents)
    ? (row.direct_parents as string[]).filter(Boolean)
    : [];
  const parentAction = directParents.find((pid) => actionById.has(pid));
  const parentPhase = directParents.find((pid) => phaseIds.has(pid));

  if (parentAction) {
    (actionById.get(parentAction)!.children as Array<Record<string, unknown>>).push(node);
  } else if (parentPhase) {
    phaseRoots.get(parentPhase)!.push(node);
  } else {
    unassigned.push(node);
  }
}

function formatPlanPhase(
  p: Record<string, unknown>,
  phaseRoots: Map<string, Array<Record<string, unknown>>>,
): Record<string, unknown> {
  const actions = (phaseRoots.get(String(p.id)) ?? []).sort((x, y) =>
    prioritySort(x as { priority: string; id: string }, y as { priority: string; id: string }),
  );
  return {
    id: p.id,
    name: p.name,
    order: p.order,
    status: p.status,
    exit_criteria: p.exit_criteria ?? [],
    actions,
  };
}

export async function getPlanTree(
  store: GraphStore,
  graph: string,
  opts?: { phase?: string; include_done?: boolean },
): Promise<Record<string, unknown>> {
  if (!(await graphExists(store, graph))) {
    return { graph, phases: [], unassigned: [] };
  }
  const includeDone = opts?.include_done ?? false;
  const [phases, actions] = await Promise.all([
    store.queryRows(
      graph,
      `MATCH (p:Phase) RETURN p.id AS id, p.name AS name, p.order AS order, p.status AS status, p.exit_criteria AS exit_criteria ORDER BY p.order`,
      undefined,
      true,
    ),
    store.queryRows(
      graph,
      `MATCH (a:Action)
       OPTIONAL MATCH (a)-[:PART_OF]->(par)
       RETURN a.id AS id, a.title AS title, a.kind AS kind, a.status AS status,
              a.priority AS priority, a.origin AS origin,
              collect(DISTINCT par.id) AS direct_parents`,
      undefined,
      true,
    ),
  ]);

  const phaseIds = new Set(phases.map((p) => String(p.id)));
  const filteredActions = actions.filter((a) => shouldIncludePlanAction(a, includeDone));
  const actionById = buildPlanActionNodes(filteredActions);
  const phaseRoots = new Map<string, Array<Record<string, unknown>>>(
    Array.from(phaseIds, (pid) => [pid, []]),
  );
  const unassigned: Array<Record<string, unknown>> = [];

  for (const a of filteredActions) {
    attachActionToTree(a, actionById, phaseIds, phaseRoots, unassigned);
  }

  const phaseTree = phases
    .filter((p) => !opts?.phase || String(p.id) === opts.phase)
    .map((p) => formatPlanPhase(p, phaseRoots));

  return { graph, phases: phaseTree, unassigned };
}
