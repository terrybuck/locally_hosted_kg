import { NodeLabelSchema } from "./schema.js";
import type { GraphStore } from "./store.js";

const PRIORITY_RANK: Record<string, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };

function hasOrder(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function compareRoadmapOrder(a?: number | null, b?: number | null): number {
  const aPlaced = hasOrder(a);
  const bPlaced = hasOrder(b);
  if (aPlaced && bPlaced) return a - b;
  if (aPlaced) return -1;
  if (bPlaced) return 1;
  return 0;
}

export function prioritySort(
  a: { priority: string; id: string; roadmap_order?: number | null },
  b: { priority: string; id: string; roadmap_order?: number | null },
): number {
  const orderCmp = compareRoadmapOrder(a.roadmap_order, b.roadmap_order);
  if (orderCmp !== 0) return orderCmp;
  const pa = PRIORITY_RANK[a.priority] ?? 9;
  const pb = PRIORITY_RANK[b.priority] ?? 9;
  return pa - pb || a.id.localeCompare(b.id);
}

export function extractPrimaryLabel(labels: unknown): string {
  if (!Array.isArray(labels)) return "Unknown";
  return (labels as string[]).find((l) => NodeLabelSchema.safeParse(l).success) ?? "Unknown";
}

export async function graphExists(store: GraphStore, graph: string): Promise<boolean> {
  const existing = await store.db.list();
  return existing.includes(graph);
}

export function positiveLimitOrUndefined(limit?: number): number | undefined {
  return (limit ?? 0) > 0 ? limit : undefined;
}

export function positiveLimitOrDefault(limit: number | undefined, fallback: number): number {
  return (limit ?? 0) > 0 ? (limit as number) : fallback;
}

export function sliceIfLimited<T>(items: T[], limit?: number): T[] {
  return items.slice(0, limit);
}
