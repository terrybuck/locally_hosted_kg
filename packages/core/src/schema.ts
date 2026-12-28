import { z } from "zod";

export const GraphNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/, "Graph name must be 1-64 alphanumeric, underscore, or hyphen characters");

export const NodeIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9:._/-]{1,160}$/, "Node ID must be 1-160 safe identifier characters");

export const ActorSchema = z.string().trim().min(1).max(120);
export const RationaleSchema = z.string().trim().min(1).max(2000);

export const NodeLabelSchema = z.enum([
  "Phase",
  "Decision",
  "Constraint",
  "Action",
  "Artifact",
  "Finding"
]);
export type NodeLabel = z.infer<typeof NodeLabelSchema>;

export const EdgeTypeSchema = z.enum([
  "PART_OF",
  "DEPENDS_ON",
  "SUPERSEDES",
  "GOVERNED_BY",
  "TOUCHES",
  "IMPLEMENTS",
  "DISCOVERED_IN"
]);
export type EdgeType = z.infer<typeof EdgeTypeSchema>;

export const PhaseStatusSchema = z.enum(["active", "completed", "planned"]);
export const DecisionStatusSchema = z.enum(["proposed", "accepted", "deferred", "superseded", "rejected"]);
export const ConstraintSeveritySchema = z.enum(["hard", "soft"]);
export const ConstraintStatusSchema = z.enum(["active", "retired"]);
export const ActionKindSchema = z.enum([
  "workstream",
  "slice",
  "spike",
  "bug",
  "tech_debt",
  "gate_fix",
  "docs"
]);
export const ActionStatusSchema = z.enum(["open", "in_progress", "done", "deferred", "obsolete"]);
export const PrioritySchema = z.enum(["p0", "p1", "p2", "p3"]);
export const ArtifactKindSchema = z.enum([
  "file",
  "package",
  "sidecar",
  "doc",
  "spike_artifact",
  "gate"
]);
export const GateStatusSchema = z.enum(["pass", "fail", "unknown"]);
export const ArtifactStatusSchema = z.enum(["active", "removed"]);
export const FindingKindSchema = z.enum([
  "benchmark",
  "risk",
  "open_question",
  "bug_root_cause",
  "spike_result"
]);
export const FindingStatusSchema = z.enum(["open", "resolved"]);
export const ApprovalStateSchema = z.enum(["proposed", "accepted", "rejected"]);
export const TouchIntentSchema = z.enum(["create", "modify", "test", "fix_gate"]);

export const PhasePayloadSchema = z.object({
  id: NodeIdSchema,
  name: z.string().trim().min(1).max(120),
  order: z.number().int().min(0).max(100),
  status: PhaseStatusSchema.default("planned"),
  exit_criteria: z.array(z.string().trim().min(1)).default([])
});
export type PhasePayload = z.infer<typeof PhasePayloadSchema>;

export const ConstraintPayloadSchema = z.object({
  id: NodeIdSchema,
  title: z.string().trim().min(1).max(200),
  rule: z.string().trim().min(1).max(4000),
  severity: ConstraintSeveritySchema.default("hard"),
  status: ConstraintStatusSchema.default("active"),
  source_ref: z.string().trim().max(300).optional()
});
export type ConstraintPayload = z.infer<typeof ConstraintPayloadSchema>;

export const DecisionPayloadSchema = z.object({
  id: NodeIdSchema,
  title: z.string().trim().min(1).max(300),
  rationale: z.string().trim().min(1).max(12000),
  alternatives: z.array(z.string().trim().min(1)).default([]),
  source_ref: z.string().trim().max(300).optional(),
  status: DecisionStatusSchema.optional()
});
export type DecisionPayload = z.infer<typeof DecisionPayloadSchema>;

export const DeadlineSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Deadline must be YYYY-MM-DD");

export const ActionPayloadSchema = z.object({
  id: NodeIdSchema,
  title: z.string().trim().min(1).max(300),
  kind: ActionKindSchema,
  description: z.string().max(12000).default(""),
  acceptance_criteria: z.array(z.string().trim().min(1)).default([]),
  priority: PrioritySchema.default("p2"),
  status: ActionStatusSchema.default("open"),
  origin: z.string().trim().min(1).max(120).default("agent"),
  evidence: z.string().trim().max(2000).optional(),
  phase_id: NodeIdSchema.optional(),
  parent_id: NodeIdSchema.optional(),
  roadmap_order: z.number().finite().optional(),
  deadline: DeadlineSchema.optional()
});
export type ActionPayload = z.infer<typeof ActionPayloadSchema>;

export const UpdateActionPayloadSchema = z.object({
  id: NodeIdSchema,
  title: z.string().trim().min(1).max(300).optional(),
  kind: ActionKindSchema.optional(),
  description: z.string().max(12000).optional(),
  acceptance_criteria: z.array(z.string().trim().min(1)).optional(),
  priority: PrioritySchema.optional(),
  origin: z.string().trim().min(1).max(120).optional(),
  roadmap_order: z.number().finite().nullable().optional(),
  deadline: DeadlineSchema.nullable().optional()
});
export type UpdateActionPayload = z.infer<typeof UpdateActionPayloadSchema>;

export const UpdateActionStatusPayloadSchema = z.object({
  id: NodeIdSchema,
  status: ActionStatusSchema,
  evidence: z.string().trim().max(2000).optional()
});
export type UpdateActionStatusPayload = z.infer<typeof UpdateActionStatusPayloadSchema>;

export const ArtifactPayloadSchema = z.object({
  id: NodeIdSchema,
  path: z.string().trim().min(1).max(400),
  kind: ArtifactKindSchema,
  gate_status: GateStatusSchema.default("unknown"),
  status: ArtifactStatusSchema.default("active"),
  summary: z.string().max(2000).optional()
});
export type ArtifactPayload = z.infer<typeof ArtifactPayloadSchema>;

export const UpdateArtifactGatePayloadSchema = z.object({
  id: NodeIdSchema,
  gate_status: GateStatusSchema,
  summary: z.string().max(2000).optional()
});
export type UpdateArtifactGatePayload = z.infer<typeof UpdateArtifactGatePayloadSchema>;

export const FindingPayloadSchema = z.object({
  id: NodeIdSchema,
  title: z.string().trim().min(1).max(300),
  kind: FindingKindSchema,
  summary: z.string().trim().min(1).max(8000),
  blocking: z.boolean().default(false),
  source_ref: z.string().trim().max(300).optional(),
  target_id: NodeIdSchema
});
export type FindingPayload = z.infer<typeof FindingPayloadSchema>;

export const ResolveFindingPayloadSchema = z.object({
  id: NodeIdSchema,
  resolution: z.string().trim().min(1).max(4000)
});
export type ResolveFindingPayload = z.infer<typeof ResolveFindingPayloadSchema>;

export const LinkNodesPayloadSchema = z.object({
  src: NodeIdSchema,
  dst: NodeIdSchema,
  relation: EdgeTypeSchema,
  reason: z.string().max(1000).optional(),
  note: z.string().max(1000).optional(),
  intent: TouchIntentSchema.optional(),
  evidence: z.string().max(2000).optional(),
  approval_state: ApprovalStateSchema.optional()
});
export type LinkNodesPayload = z.infer<typeof LinkNodesPayloadSchema>;

export const SupersedeActionPayloadSchema = z.object({
  new_action_id: NodeIdSchema,
  old_action_id: NodeIdSchema
});
export type SupersedeActionPayload = z.infer<typeof SupersedeActionPayloadSchema>;

export const ProposeDecisionSupersedePayloadSchema = z.object({
  new_decision_id: NodeIdSchema,
  old_decision_id: NodeIdSchema
});
export type ProposeDecisionSupersedePayload = z.infer<typeof ProposeDecisionSupersedePayloadSchema>;

export const ApproveDecisionPayloadSchema = z.object({
  id: NodeIdSchema,
  decision: z.enum(["accepted", "rejected", "deferred"]),
  note: z.string().max(2000).optional()
});
export type ApproveDecisionPayload = z.infer<typeof ApproveDecisionPayloadSchema>;

export const ReparentActionPayloadSchema = z.object({
  action_id: NodeIdSchema,
  new_parent_id: NodeIdSchema,
  remove_old_phase_links: z.boolean().default(true),
  remove_old_action_parents: z.boolean().default(false)
});
export type ReparentActionPayload = z.infer<typeof ReparentActionPayloadSchema>;

export const GraphKindSchema = z.enum(["project", "informational", "system"]);
export type GraphKind = z.infer<typeof GraphKindSchema>;
export const DEFAULT_GRAPH_KIND: GraphKind = "project";

export const SetGraphMetaPayloadSchema = z.object({
  kind: GraphKindSchema
});
export type SetGraphMetaPayload = z.infer<typeof SetGraphMetaPayloadSchema>;

export const GraphEventOpSchema = z.enum([
  "upsert_phase",
  "upsert_constraint",
  "propose_decision",
  "seed_decision",
  "approve_decision",
  "upsert_action",
  "update_action",
  "update_action_status",
  "reparent_action",
  "upsert_artifact",
  "update_artifact_gate",
  "record_finding",
  "resolve_finding",
  "link_nodes",
  "supersede_action",
  "propose_decision_supersede",
  "set_graph_meta"
]);
export type GraphEventOp = z.infer<typeof GraphEventOpSchema>;

export const GraphEventSchema = z.object({
  seq: z.number().int().positive(),
  ts: z.string().datetime(),
  graph: GraphNameSchema,
  actor: ActorSchema,
  op: GraphEventOpSchema,
  rationale: RationaleSchema,
  payload: z.record(z.string(), z.unknown())
});
export type GraphEvent = z.infer<typeof GraphEventSchema>;

export const ExportViewTypeSchema = z.enum([
  "mvp_roadmap",
  "critical_path",
  "decisions",
  "tech_debt",
  "history",
  "full"
]);
export type ExportViewType = z.infer<typeof ExportViewTypeSchema>;
