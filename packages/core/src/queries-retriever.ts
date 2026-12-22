import { GraphNameSchema } from "./schema.js";
import type { GraphStore } from "./store.js";
import { exportCanonicalSnapshot } from "./queries-audit.js";

export interface NodeIndexItem {
  id: string;
  label: string;
  title: string;
  status: string;
  kind?: string;
  priority?: string;
  summary: string;
}

export interface NodeIndexResult {
  graph: string;
  last_seq: number;
  count: number;
  items: NodeIndexItem[];
}

export interface HydrateNodesOptions {
  node_ids: string[];
  include_pinned?: boolean;
  include_safety_edges?: boolean;
}

export interface HydratedGraphResult {
  graph: string;
  last_seq: number;
  requested_ids: string[];
  pinned_ids: string[];
  expanded_ids: string[];
  nodes: Array<{ id: string; label: string; props: Record<string, unknown> }>;
  edges: Array<{ src: string; type: string; dst: string; props: Record<string, unknown> }>;
}

const SAFETY_EDGE_TYPES = new Set(["SUPERSEDES", "GOVERNED_BY", "DEPENDS_ON"]);

function strProp(props: Record<string, unknown>, key: string): string {
  const val = props[key];
  return typeof val === "string" ? val : "";
}

function compactSummary(props: Record<string, unknown>): string {
  const raw =
    strProp(props, "summary") ||
    strProp(props, "rule") ||
    strProp(props, "rationale") ||
    strProp(props, "description") ||
    strProp(props, "path");
  const singleLine = raw.replace(/\s+/g, " ").trim();
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}...` : singleLine;
}

export async function getNodeIndex(store: GraphStore, graph: string): Promise<NodeIndexResult> {
  const g = GraphNameSchema.parse(graph);
  const snap = await exportCanonicalSnapshot(store, g);
  const items: NodeIndexItem[] = snap.nodes.map((node) => {
    const kind = strProp(node.props, "kind");
    const priority = strProp(node.props, "priority");
    return {
      id: node.id,
      label: node.label,
      title: strProp(node.props, "title") || strProp(node.props, "name") || node.id,
      status: strProp(node.props, "status"),
      ...(kind ? { kind } : {}),
      ...(priority ? { priority } : {}),
      summary: compactSummary(node.props),
    };
  });
  return { graph: g, last_seq: snap.last_seq, count: items.length, items };
}

function isPinnedNode(node: { label: string; props: Record<string, unknown> }): boolean {
  const status = strProp(node.props, "status");
  if (node.label === "Constraint" && status === "active") return true;
  return node.label === "Decision" && status === "accepted";
}

function collectPinnedIds(
  nodes: Array<{ id: string; label: string; props: Record<string, unknown> }>,
  includePinned: boolean,
): Set<string> {
  const pinnedSet = new Set<string>();
  if (!includePinned) return pinnedSet;
  for (const node of nodes) {
    if (isPinnedNode(node)) pinnedSet.add(node.id);
  }
  return pinnedSet;
}

function expandSafetyEdge(
  edge: { src: string; type: string; dst: string; props: Record<string, unknown> },
  coreSet: Set<string>,
  nodeById: Map<string, { id: string; label: string; props: Record<string, unknown> }>,
  expandedSet: Set<string>,
): void {
  if (!coreSet.has(edge.src) && nodeById.has(edge.src)) expandedSet.add(edge.src);
  if (!coreSet.has(edge.dst) && nodeById.has(edge.dst)) expandedSet.add(edge.dst);
}

function isSafetyEdgeTouchingCore(
  edge: { src: string; type: string; dst: string },
  coreSet: Set<string>,
  includeSafety: boolean,
): boolean {
  if (!includeSafety || !SAFETY_EDGE_TYPES.has(edge.type)) return false;
  return coreSet.has(edge.src) || coreSet.has(edge.dst);
}

function collectEdgesAndExpanded(
  edges: Array<{ src: string; type: string; dst: string; props: Record<string, unknown> }>,
  coreSet: Set<string>,
  nodeById: Map<string, { id: string; label: string; props: Record<string, unknown> }>,
  includeSafety: boolean,
): { matchedEdges: typeof edges; expandedSet: Set<string> } {
  const expandedSet = new Set<string>();
  const matchedEdges: typeof edges = [];
  for (const edge of edges) {
    if (isSafetyEdgeTouchingCore(edge, coreSet, includeSafety)) {
      matchedEdges.push(edge);
      expandSafetyEdge(edge, coreSet, nodeById, expandedSet);
    } else if (coreSet.has(edge.src) && coreSet.has(edge.dst)) {
      matchedEdges.push(edge);
    }
  }
  return { matchedEdges, expandedSet };
}

export async function hydrateNodes(
  store: GraphStore,
  graph: string,
  opts: HydrateNodesOptions,
): Promise<HydratedGraphResult> {
  const g = GraphNameSchema.parse(graph);
  const snap = await exportCanonicalSnapshot(store, g);
  const nodeById = new Map(snap.nodes.map((n) => [n.id, n]));
  const requestedSet = new Set(opts.node_ids.filter((id) => nodeById.has(id)));
  const pinnedSet = collectPinnedIds(snap.nodes, opts.include_pinned ?? true);
  const coreSet = new Set<string>([...requestedSet, ...pinnedSet]);
  const { matchedEdges, expandedSet } = collectEdgesAndExpanded(
    snap.edges,
    coreSet,
    nodeById,
    opts.include_safety_edges ?? true,
  );
  const allIds = [...new Set([...coreSet, ...expandedSet])].sort();
  const nodes = allIds
    .map((id) => nodeById.get(id))
    .filter((n): n is NonNullable<typeof n> => n !== undefined);

  return {
    graph: g,
    last_seq: snap.last_seq,
    requested_ids: [...requestedSet].sort(),
    pinned_ids: [...pinnedSet].sort(),
    expanded_ids: [...expandedSet].sort(),
    nodes,
    edges: matchedEdges,
  };
}
