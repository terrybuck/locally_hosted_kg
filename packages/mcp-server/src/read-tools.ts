import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ActionKindSchema,
  EdgeTypeSchema,
  ExportViewTypeSchema,
  NodeIdSchema,
  NodeLabelSchema,
  auditGraph,
  cypherRead,
  exportView,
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
  searchNodes,
  type GraphStore,
} from "@repo-graphs/core";
import { wrapTool } from "./tool-helpers.js";

export function registerReadTools(
  server: McpServer,
  store: GraphStore,
  graphParam: z.ZodDefault<z.ZodString>,
): void {
  server.tool(
    "list_graphs",
    "List all available project graphs, event log counts, and sync status.",
    {},
    wrapTool(async () => ({ graphs: await listGraphs(store) })),
  );

  server.tool(
    "search_nodes",
    "Search nodes across the graph by keyword, label, or status without writing Cypher.",
    {
      graph: graphParam,
      query: z.string().max(200).optional().describe("Substring match against id, title, origin, or body"),
      label: NodeLabelSchema.optional(),
      status: z.string().max(60).optional(),
      limit: z.number().int().positive().max(200).default(50),
    },
    wrapTool(async ({ graph, query, label, status, limit }) =>
      searchNodes(store, graph, { query, label, status, limit }),
    ),
  );

  server.tool(
    "get_frontier",
    "Deterministically compute leaf ready-to-work, in-progress, blocked actions, and container workstreams (with exact blocker IDs and unlock counts).",
    {
      graph: graphParam,
      phase: NodeIdSchema.optional().describe("Optional phase filter, e.g. 'phase:mvp'"),
      kind: ActionKindSchema.optional().describe("Optional action kind filter"),
      limit: z.number().int().positive().max(200).optional(),
    },
    wrapTool(async ({ graph, phase, kind, limit }) =>
      getFrontier(store, graph, { phase, kind, limit }),
    ),
  );

  server.tool(
    "get_roadmap",
    "Return active actions ordered along the priority-first roadmap timeline (placed items sorted by roadmap_order, unplaced backlog, and DEPENDS_ON edges).",
    {
      graph: graphParam,
      phase: NodeIdSchema.optional().describe("Optional phase filter, e.g. 'phase:mvp'"),
      kind: ActionKindSchema.optional().describe("Optional action kind filter"),
    },
    wrapTool(async ({ graph, phase, kind }) =>
      getRoadmap(store, graph, { phase, kind }),
    ),
  );

  server.tool(
    "get_action_context",
    "One-shot briefing for an action: acceptance criteria, deduplicated parents, children, dependencies, unlocks, governing decisions/constraints, artifacts, and findings.",
    {
      graph: graphParam,
      action_id: NodeIdSchema,
    },
    wrapTool(async ({ graph, action_id }) => getActionContext(store, graph, action_id)),
  );

  server.tool(
    "get_plan_tree",
    "Hierarchical Phase -> Workstream -> Slice/Action tree.",
    {
      graph: graphParam,
      phase: NodeIdSchema.optional(),
      include_done: z.boolean().default(false),
    },
    wrapTool(async ({ graph, phase, include_done }) =>
      getPlanTree(store, graph, { phase, include_done }),
    ),
  );

  server.tool(
    "get_pending_decisions",
    "List proposed Decisions (ADRs) and proposed Decision supersessions awaiting human approval.",
    { graph: graphParam },
    wrapTool(async ({ graph }) => getPendingDecisions(store, graph)),
  );

  server.tool(
    "get_subgraph",
    "Bounded neighborhood traversal around a node ID (depth 1-4).",
    {
      graph: graphParam,
      root_id: NodeIdSchema,
      depth: z.number().int().min(1).max(4).default(2),
      edge_types: z.array(EdgeTypeSchema).optional(),
    },
    wrapTool(async ({ graph, root_id, depth, edge_types }) =>
      getSubgraph(store, graph, root_id, depth, edge_types),
    ),
  );

  server.tool(
    "audit_graph",
    "Run deterministic integrity & drift checks: orphans, multi-phase actions, deadlocks, stale in_progress, completed containers, pending decisions, blocking findings, failing gates, unimplemented ADRs.",
    {
      graph: graphParam,
      stale_days: z.number().int().positive().max(365).default(7),
    },
    wrapTool(async ({ graph, stale_days }) => auditGraph(store, graph, { stale_days })),
  );

  server.tool(
    "export_view",
    "Export a compact, deterministic JSON projection designed for generating tailored local HTML views for human review.",
    {
      graph: graphParam,
      view: ExportViewTypeSchema.default("mvp_roadmap"),
    },
    wrapTool(async ({ graph, view }) => exportView(store, graph, view)),
  );

  server.tool(
    "get_node_history",
    "Return full chronological change history for any node ID (field-level before/after diffs, timestamps, actors, rationales, and supersession lineage).",
    {
      graph: graphParam,
      node_id: NodeIdSchema,
      include_edges: z.boolean().default(true),
      limit: z.number().int().positive().max(500).optional(),
    },
    wrapTool(async ({ graph, node_id, include_edges, limit }) =>
      getNodeHistory(store, graph, node_id, { include_edges, limit }),
    ),
  );

  server.tool(
    "get_decision_history",
    "Return full lifecycle history of every Decision (ADR): valid_from/valid_to, approvals, supersession chains, implementers, and chronological decision events.",
    { graph: graphParam },
    wrapTool(async ({ graph }) => getDecisionHistory(store, graph)),
  );

  server.tool(
    "get_change_log",
    "Query when and why decisions, plans, or implementations changed across the graph (filter by scope, time window, sequence, actor, or exclude initial seed).",
    {
      graph: graphParam,
      scope: z.enum(["decisions", "plan", "implementation", "all"]).default("all"),
      since: z.string().datetime().optional().describe("ISO-8601 lower bound timestamp"),
      until: z.string().datetime().optional().describe("ISO-8601 upper bound timestamp"),
      since_seq: z.number().int().nonnegative().optional(),
      actor: z.string().max(120).optional(),
      exclude_seed: z.boolean().default(false),
      limit: z.number().int().positive().max(500).default(100),
    },
    wrapTool(async ({ graph, ...opts }) => getChangeLog(store, graph, opts)),
  );

  server.tool(
    "get_node_index",
    "Return a compact, deterministic 1-line index of all nodes (with graph last_seq) for fast-tier retrieval and caching.",
    { graph: graphParam },
    wrapTool(async ({ graph }) => getNodeIndex(store, graph)),
  );

  server.tool(
    "hydrate_nodes",
    "Deterministically hydrate canonical node payloads by ID with optional pinned active Constraints / accepted Decisions and 1-hop safety edges (SUPERSEDES, GOVERNED_BY, DEPENDS_ON).",
    {
      graph: graphParam,
      node_ids: z.array(NodeIdSchema).max(100),
      include_pinned: z.boolean().default(true),
      include_safety_edges: z.boolean().default(true),
    },
    wrapTool(async ({ graph, node_ids, include_pinned, include_safety_edges }) =>
      hydrateNodes(store, graph, { node_ids, include_pinned, include_safety_edges }),
    ),
  );

  server.tool(
    "cypher_read",
    "Execute a read-only OpenCypher query (MATCH/RETURN only; writes, procedures, semicolons, and _Meta access are rejected).",
    {
      graph: graphParam,
      query: z.string().min(1).max(8000),
      params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
    },
    wrapTool(async ({ graph, query, params }) => cypherRead(store, graph, query, params)),
  );
}
