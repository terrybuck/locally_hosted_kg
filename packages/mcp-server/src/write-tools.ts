import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  ActionKindSchema,
  ActionStatusSchema,
  ActorSchema,
  ApproveDecisionPayloadSchema,
  ArtifactKindSchema,
  ArtifactStatusSchema,
  DeadlineSchema,
  FindingPayloadSchema,
  GateStatusSchema,
  LinkNodesPayloadSchema,
  NodeIdSchema,
  PrioritySchema,
  ProposeDecisionSupersedePayloadSchema,
  RationaleSchema,
  ResolveFindingPayloadSchema,
  SetGraphMetaPayloadSchema,
  SupersedeActionPayloadSchema,
  UpdateActionPayloadSchema,
  UpdateActionStatusPayloadSchema,
  UpdateArtifactGatePayloadSchema,
  exportCanonicalSnapshot,
  resolveRoadmapPlacement,
  type GraphStore,
} from "@repo-graphs/core";
import { commitAndSummarize, wrapTool } from "./tool-helpers.js";

function registerActionWriteTools(
  server: McpServer,
  store: GraphStore,
  baseWriteParams: {
    graph: z.ZodDefault<z.ZodString>;
    actor: typeof ActorSchema;
    rationale: typeof RationaleSchema;
  },
): void {
  server.tool(
    "upsert_action",
    "Create an Action (or update preserving any omitted optional fields). Use update_action for partial metadata edits and update_action_status for status transitions.",
    {
      ...baseWriteParams,
      id: NodeIdSchema,
      title: z.string().trim().min(1).max(300),
      kind: ActionKindSchema,
      description: z.string().max(12000).optional(),
      acceptance_criteria: z.array(z.string().trim().min(1)).optional(),
      priority: PrioritySchema.optional(),
      status: ActionStatusSchema.optional(),
      origin: z.string().trim().min(1).max(120).optional(),
      evidence: z.string().trim().max(2000).optional(),
      phase_id: NodeIdSchema.optional(),
      parent_id: NodeIdSchema.optional(),
      roadmap_order: z.number().finite().optional(),
      deadline: DeadlineSchema.optional(),
    },
    wrapTool(async (args) =>
      commitAndSummarize(store, "upsert_action", args, (_ev, p) => ({ id: p.id })),
    ),
  );

  server.tool(
    "update_action",
    "Partially update metadata on an existing Action (title, kind, description, acceptance_criteria, priority, origin, roadmap_order, deadline) without touching status or edges.",
    { ...baseWriteParams, ...UpdateActionPayloadSchema.shape },
    wrapTool(async (args) =>
      commitAndSummarize(store, "update_action", args, (_ev, p) => ({ id: p.id })),
    ),
  );

  server.tool(
    "place_on_roadmap",
    "Place or reposition an Action on the priority-first roadmap timeline (by explicit order, before/after another placed Action, or unplace) with an optional YYYY-MM-DD deadline.",
    {
      ...baseWriteParams,
      id: NodeIdSchema,
      order: z.number().finite().optional().describe("Explicit numeric roadmap_order"),
      before_id: NodeIdSchema.optional().describe("Place immediately before this placed Action ID"),
      after_id: NodeIdSchema.optional().describe("Place immediately after this placed Action ID"),
      unplace: z.boolean().optional().describe("Remove from the roadmap timeline back to unplaced backlog"),
      deadline: DeadlineSchema.nullable().optional().describe("Optional YYYY-MM-DD deadline (null to clear)"),
    },
    wrapTool(async ({ graph, actor, rationale, id, order, before_id, after_id, unplace, deadline }) => {
      const roadmapOrder = await resolveRoadmapPlacement(store, graph, {
        action_id: id,
        order,
        before_id,
        after_id,
        unplace,
      });
      const payload: Record<string, unknown> = { id, roadmap_order: roadmapOrder };
      if (deadline !== undefined) payload.deadline = deadline;
      const ev = await store.commitOp(graph, actor, rationale, "update_action", payload);
      return { seq: ev.seq, ts: ev.ts, op: ev.op, id, roadmap_order: roadmapOrder, ...(deadline !== undefined ? { deadline } : {}) };
    }),
  );

  server.tool(
    "update_action_status",
    "Transition an Action's status (open | in_progress | done | deferred | obsolete). Marking 'done' requires non-empty evidence.",
    { ...baseWriteParams, ...UpdateActionStatusPayloadSchema.shape },
    wrapTool(async (args) =>
      commitAndSummarize(store, "update_action_status", args, (_ev, p) => ({
        id: p.id,
        status: p.status,
      })),
    ),
  );

  const { approval_state: _omitApproval, ...linkFields } = LinkNodesPayloadSchema.shape;
  server.tool(
    "link_nodes",
    "Create a typed edge between existing nodes. Validates allowed endpoint labels, rejects cycles on DEPENDS_ON / PART_OF, and blocks multi-phase assignment.",
    { ...baseWriteParams, ...linkFields },
    wrapTool(async (args) =>
      commitAndSummarize(store, "link_nodes", args, (_ev, p) => ({
        src: p.src,
        relation: p.relation,
        dst: p.dst,
      })),
    ),
  );

  server.tool(
    "supersede_action",
    "Mark an older Action as obsolete (setting valid_to) and record a cycle-checked SUPERSEDES edge from the replacement Action.",
    { ...baseWriteParams, ...SupersedeActionPayloadSchema.shape },
    wrapTool(async (args) => commitAndSummarize(store, "supersede_action", args, (_ev, p) => p)),
  );
}

function registerGovernanceAndArtifactTools(
  server: McpServer,
  store: GraphStore,
  baseWriteParams: {
    graph: z.ZodDefault<z.ZodString>;
    actor: typeof ActorSchema;
    rationale: typeof RationaleSchema;
  },
  enableDecisionApprovalTool?: boolean,
): void {
  server.tool(
    "propose_decision",
    "Propose a new architectural Decision (ADR). Always created with status='proposed' until explicitly approved by the human.",
    {
      ...baseWriteParams,
      id: NodeIdSchema,
      title: z.string().trim().min(1).max(300),
      decision_rationale: z.string().trim().min(1).max(12000),
      alternatives: z.array(z.string().trim().min(1)).default([]),
      source_ref: z.string().trim().max(300).optional(),
    },
    wrapTool(async ({ graph, actor, rationale, decision_rationale, ...rest }) => {
      const ev = await store.commitOp(graph, actor, rationale, "propose_decision", {
        ...rest,
        rationale: decision_rationale,
      });
      return { seq: ev.seq, ts: ev.ts, op: ev.op, id: rest.id, status: "proposed" };
    }),
  );

  server.tool(
    "propose_decision_supersede",
    "Propose that a new Decision supersedes an existing Decision (approval_state='proposed'; does not invalidate old Decision until human approval).",
    { ...baseWriteParams, ...ProposeDecisionSupersedePayloadSchema.shape },
    wrapTool(async (args) =>
      commitAndSummarize(store, "propose_decision_supersede", args, (_ev, p) => ({
        approval_state: "proposed",
        ...p,
      })),
    ),
  );

  server.tool(
    "record_finding",
    "Record an empirical Finding (benchmark, risk, open_question, bug_root_cause, spike_result) linked to an Action or Artifact.",
    { ...baseWriteParams, ...FindingPayloadSchema.shape },
    wrapTool(async (args) =>
      commitAndSummarize(store, "record_finding", args, (_ev, p) => ({
        id: p.id,
        target_id: p.target_id,
      })),
    ),
  );

  server.tool(
    "resolve_finding",
    "Mark an open Finding as resolved with a resolution note.",
    { ...baseWriteParams, ...ResolveFindingPayloadSchema.shape },
    wrapTool(async (args) =>
      commitAndSummarize(store, "resolve_finding", args, (_ev, p) => ({
        id: p.id,
        status: "resolved",
      })),
    ),
  );

  server.tool(
    "upsert_artifact",
    "Create or update an Artifact node (file, package, sidecar, doc, spike_artifact, gate), preserving gate_status if omitted.",
    {
      ...baseWriteParams,
      id: NodeIdSchema,
      path: z.string().trim().min(1).max(400),
      kind: ArtifactKindSchema,
      gate_status: GateStatusSchema.optional(),
      status: ArtifactStatusSchema.default("active"),
      summary: z.string().max(2000).optional(),
    },
    wrapTool(async (args) =>
      commitAndSummarize(store, "upsert_artifact", args, (_ev, p) => ({ id: p.id })),
    ),
  );

  server.tool(
    "update_artifact_gate",
    "Update only the gate_status (pass | fail | unknown) and optional summary on an existing Artifact.",
    { ...baseWriteParams, ...UpdateArtifactGatePayloadSchema.shape },
    wrapTool(async (args) =>
      commitAndSummarize(store, "update_artifact_gate", args, (_ev, p) => ({
        id: p.id,
        gate_status: p.gate_status,
      })),
    ),
  );

  server.tool(
    "set_graph_meta",
    "Set graph classification metadata (kind: project | informational | system).",
    { ...baseWriteParams, ...SetGraphMetaPayloadSchema.shape },
    wrapTool(async (args) =>
      commitAndSummarize(store, "set_graph_meta", args, (_ev, p) => ({ kind: p.kind })),
    ),
  );

  server.tool(
    "write_snapshot",
    "Export a canonically sorted snapshot.json file to graphs/<graph>/snapshot.json for git backup.",
    { graph: baseWriteParams.graph },
    wrapTool(async ({ graph }) => {
      const snap = await exportCanonicalSnapshot(store, graph);
      const outPath = store.eventLog.writeSnapshot(graph, snap);
      return { graph, path: outPath, last_seq: snap.last_seq, counts: snap.counts };
    }),
  );

  if (enableDecisionApprovalTool) {
    server.tool(
      "approve_decision",
      "HUMAN-GATED: Promote a proposed Decision to accepted/rejected/deferred (and activate pending SUPERSEDES edges). Only call after explicit human approval.",
      { ...baseWriteParams, ...ApproveDecisionPayloadSchema.shape },
      wrapTool(async (args) => commitAndSummarize(store, "approve_decision", args, (_ev, p) => p)),
    );
  }
}

export function registerWriteTools(
  server: McpServer,
  store: GraphStore,
  graphParam: z.ZodDefault<z.ZodString>,
  enableDecisionApprovalTool?: boolean,
): void {
  const baseWriteParams = {
    graph: graphParam,
    actor: ActorSchema,
    rationale: RationaleSchema,
  };
  registerActionWriteTools(server, store, baseWriteParams);
  registerGovernanceAndArtifactTools(server, store, baseWriteParams, enableDecisionApprovalTool);
}
