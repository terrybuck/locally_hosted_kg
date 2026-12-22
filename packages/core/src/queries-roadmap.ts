import { GuardrailError } from "./guardrails.js";
import { GraphNameSchema } from "./schema.js";
import type { GraphStore } from "./store.js";
import { graphExists, prioritySort } from "./queries-helpers.js";
import { getFrontier, type FrontierAction } from "./queries-frontier.js";

export interface RoadmapDepEdge {
  src: string;
  dst: string;
  reason: string;
}

export interface RoadmapResult {
  graph: string;
  summary: {
    placed: number;
    unplaced: number;
    done: number;
  };
  placed: FrontierAction[];
  unplaced: FrontierAction[];
  dependencies: RoadmapDepEdge[];
}

export interface RoadmapPlacementOptions {
  action_id: string;
  order?: number;
  before_id?: string;
  after_id?: string;
  unplace?: boolean;
}

const DEFAULT_ORDER_STEP = 100;

function hasFiniteOrder<T extends { roadmap_order?: number }>(
  item: T,
): item is T & { roadmap_order: number } {
  return typeof item.roadmap_order === "number" && Number.isFinite(item.roadmap_order);
}

function findAnchorIndex(
  others: ReadonlyArray<{ id: string; roadmap_order: number }>,
  anchorId: string,
): number {
  const idx = others.findIndex((item) => item.id === anchorId);
  if (idx < 0) {
    throw new GuardrailError("ROADMAP_ANCHOR_NOT_FOUND", `Anchor action ${anchorId} is not placed on the roadmap`);
  }
  return idx;
}

function computeOrderBefore(
  others: ReadonlyArray<{ id: string; roadmap_order: number }>,
  beforeId: string,
): number {
  const idx = findAnchorIndex(others, beforeId);
  const prev = idx > 0 ? others[idx - 1].roadmap_order : others[idx].roadmap_order - DEFAULT_ORDER_STEP;
  return (prev + others[idx].roadmap_order) / 2;
}

function computeOrderAfter(
  others: ReadonlyArray<{ id: string; roadmap_order: number }>,
  afterId: string,
): number {
  const idx = findAnchorIndex(others, afterId);
  const next =
    idx + 1 < others.length ? others[idx + 1].roadmap_order : others[idx].roadmap_order + DEFAULT_ORDER_STEP;
  return (others[idx].roadmap_order + next) / 2;
}

function computeRelativeOrder(
  others: ReadonlyArray<{ id: string; roadmap_order: number }>,
  beforeId?: string,
  afterId?: string,
): number {
  if (beforeId) return computeOrderBefore(others, beforeId);
  if (afterId) return computeOrderAfter(others, afterId);
  const last = others.length > 0 ? others[others.length - 1].roadmap_order : 0;
  return last + DEFAULT_ORDER_STEP;
}

export function computeRoadmapOrder(
  placed: ReadonlyArray<{ id: string; roadmap_order: number }>,
  opts: RoadmapPlacementOptions,
): number | null {
  if (opts.unplace) return null;
  if (typeof opts.order === "number" && Number.isFinite(opts.order)) {
    return opts.order;
  }
  const others = placed
    .filter((item) => item.id !== opts.action_id)
    .sort((a, b) => a.roadmap_order - b.roadmap_order || a.id.localeCompare(b.id));
  return computeRelativeOrder(others, opts.before_id, opts.after_id);
}

function emptyRoadmapResult(graph: string): RoadmapResult {
  return {
    graph,
    summary: { placed: 0, unplaced: 0, done: 0 },
    placed: [],
    unplaced: [],
    dependencies: [],
  };
}

function collectActiveActions(frontier: Awaited<ReturnType<typeof getFrontier>>): FrontierAction[] {
  return [...frontier.in_progress, ...frontier.ready, ...frontier.blocked, ...frontier.containers];
}

export async function getRoadmap(
  store: GraphStore,
  graph: string,
  opts?: { phase?: string; kind?: string },
): Promise<RoadmapResult> {
  GraphNameSchema.parse(graph);
  if (!(await graphExists(store, graph))) {
    return emptyRoadmapResult(graph);
  }

  const [frontier, depRows] = await Promise.all([
    getFrontier(store, graph, { phase: opts?.phase, kind: opts?.kind }),
    store.queryRows(
      graph,
      `MATCH (a:Action)-[r:DEPENDS_ON]->(b:Action)
       RETURN a.id AS src, b.id AS dst, coalesce(r.reason, '') AS reason
       ORDER BY a.id, b.id`,
      undefined,
      true,
    ),
  ]);

  const active = collectActiveActions(frontier);
  const placed = active.filter(hasFiniteOrder).sort(prioritySort);
  const unplaced = active.filter((item) => !hasFiniteOrder(item)).sort(prioritySort);
  const activeIds = new Set(active.map((item) => item.id));
  const dependencies: RoadmapDepEdge[] = depRows
    .map((row) => ({
      src: String(row.src),
      dst: String(row.dst),
      reason: String(row.reason ?? ""),
    }))
    .filter((edge) => activeIds.has(edge.src) && activeIds.has(edge.dst));

  return {
    graph,
    summary: {
      placed: placed.length,
      unplaced: unplaced.length,
      done: frontier.summary.done,
    },
    placed,
    unplaced,
    dependencies,
  };
}

export async function resolveRoadmapPlacement(
  store: GraphStore,
  graph: string,
  opts: RoadmapPlacementOptions,
): Promise<number | null> {
  if (opts.unplace) return null;
  if (typeof opts.order === "number" && Number.isFinite(opts.order)) {
    return opts.order;
  }
  const roadmap = await getRoadmap(store, graph);
  const placed = roadmap.placed
    .filter(hasFiniteOrder)
    .map((item) => ({ id: item.id, roadmap_order: item.roadmap_order }));
  return computeRoadmapOrder(placed, opts);
}
