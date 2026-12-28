import type { QueryParams } from "falkordb/dist/src/types/query-options.js";
import {
  ActionPayloadSchema,
  ApproveDecisionPayloadSchema,
  ArtifactPayloadSchema,
  ConstraintPayloadSchema,
  DecisionPayloadSchema,
  FindingPayloadSchema,
  LinkNodesPayloadSchema,
  PhasePayloadSchema,
  ProposeDecisionSupersedePayloadSchema,
  ReparentActionPayloadSchema,
  ResolveFindingPayloadSchema,
  SetGraphMetaPayloadSchema,
  SupersedeActionPayloadSchema,
  UpdateActionPayloadSchema,
  UpdateActionStatusPayloadSchema,
  UpdateArtifactGatePayloadSchema,
  type GraphEvent,
  type GraphEventOp,
} from "./schema.js";
import type { StoreQueryContext } from "./store-types.js";

type OpApplier = (ctx: StoreQueryContext, graph: string, event: GraphEvent) => Promise<void>;

function appendOptionalAssignments(
  alias: string,
  fields: Record<string, unknown>,
  setClauses: string[],
  params: QueryParams,
): void {
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== "") {
      setClauses.push(`${alias}.${key} = $${key}`);
      params[key] = value as QueryParams[string];
    }
  }
}

async function applyUpsertPhase(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = PhasePayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MERGE (n:Phase {id: $id})
     ON CREATE SET n.created_at = $ts, n.created_by = $actor
     SET n.name = $name, n.order = $order, n.status = $status,
         n.exit_criteria = $exit_criteria, n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      name: d.name,
      order: d.order,
      status: d.status,
      exit_criteria: d.exit_criteria,
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applyUpsertConstraint(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = ConstraintPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MERGE (n:Constraint {id: $id})
     ON CREATE SET n.created_at = $ts, n.created_by = $actor
     SET n.title = $title, n.rule = $rule, n.severity = $severity,
         n.status = $status, n.source_ref = $source_ref,
         n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      title: d.title,
      rule: d.rule,
      severity: d.severity,
      status: d.status,
      source_ref: d.source_ref ?? "",
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applyDecisionUpsert(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = DecisionPayloadSchema.parse(event.payload);
  const status = event.op === "propose_decision" ? "proposed" : (d.status ?? "accepted");
  await ctx.queryRows(
    graph,
    `MERGE (n:Decision {id: $id})
     ON CREATE SET n.created_at = $ts, n.created_by = $actor, n.valid_from = $ts
     SET n.title = $title, n.rationale = $rationale, n.alternatives = $alternatives,
         n.source_ref = $source_ref, n.status = $status,
         n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      title: d.title,
      rationale: d.rationale,
      alternatives: d.alternatives,
      source_ref: d.source_ref ?? "",
      status,
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applyApproveDecision(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = ApproveDecisionPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MATCH (n:Decision {id: $id})
     SET n.status = $decision, n.approval_note = $note,
         n.approved_at = $ts, n.approved_by = $actor,
         n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      decision: d.decision,
      note: d.note ?? event.rationale,
      ts: event.ts,
      actor: event.actor,
    },
  );
  if (d.decision === "accepted") {
    await ctx.queryRows(
      graph,
      `MATCH (n:Decision {id: $id})-[r:SUPERSEDES]->(old:Decision)
       WHERE r.approval_state = 'proposed'
       SET r.approval_state = 'accepted', r.effective_at = $ts,
           old.status = 'superseded', old.valid_to = $ts,
           old.updated_at = $ts, old.updated_by = $actor`,
      { id: d.id, ts: event.ts, actor: event.actor },
    );
  } else if (d.decision === "rejected") {
    await ctx.queryRows(
      graph,
      `MATCH (n:Decision {id: $id})-[r:SUPERSEDES]->(:Decision)
       WHERE r.approval_state = 'proposed'
       SET r.approval_state = 'rejected'`,
      { id: d.id },
    );
  }
}

function appendActionRoadmapClauses(
  d: { roadmap_order?: number; deadline?: string },
  params: QueryParams,
): string {
  const extraSet: string[] = [];
  if (d.roadmap_order !== undefined) {
    extraSet.push(", n.roadmap_order = $roadmap_order");
    params.roadmap_order = d.roadmap_order;
  }
  if (d.deadline !== undefined) {
    extraSet.push(", n.deadline = $deadline");
    params.deadline = d.deadline;
  }
  return extraSet.join("");
}

async function applyUpsertAction(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = ActionPayloadSchema.parse(event.payload);
  const { ts, actor } = event;
  const params: QueryParams = {
    id: d.id,
    title: d.title,
    kind: d.kind,
    description: d.description,
    acceptance_criteria: d.acceptance_criteria,
    priority: d.priority,
    status: d.status,
    origin: d.origin,
    evidence: d.evidence ?? "",
    ts,
    actor,
  };
  const extraClause = appendActionRoadmapClauses(d, params);
  await ctx.queryRows(
    graph,
    `MERGE (n:Action {id: $id})
     ON CREATE SET n.created_at = $ts, n.created_by = $actor, n.valid_from = $ts
     SET n.title = $title, n.kind = $kind, n.description = $description,
         n.acceptance_criteria = $acceptance_criteria, n.priority = $priority,
         n.status = $status, n.origin = $origin,
         n.evidence = CASE WHEN $evidence <> '' THEN $evidence ELSE coalesce(n.evidence, '') END,
         n.completed_at = CASE WHEN $status = 'done' THEN coalesce(n.completed_at, $ts) ELSE n.completed_at END,
         n.updated_at = $ts, n.updated_by = $actor${extraClause}`,
    params,
  );
  if (d.phase_id) {
    await ctx.queryRows(
      graph,
      `MATCH (a:Action {id: $id})-[old:PART_OF]->(oldPh:Phase) WHERE oldPh.id <> $phase_id DELETE old`,
      { id: d.id, phase_id: d.phase_id },
    );
    await ctx.queryRows(
      graph,
      `MATCH (a:Action {id: $id}), (ph:Phase {id: $phase_id})
       MERGE (a)-[r:PART_OF]->(ph)
       ON CREATE SET r.created_at = $ts, r.actor = $actor`,
      { id: d.id, phase_id: d.phase_id, ts, actor },
    );
  }
  if (d.parent_id) {
    await ctx.queryRows(
      graph,
      `MATCH (a:Action {id: $id}), (par {id: $parent_id})
       MERGE (a)-[r:PART_OF]->(par)
       ON CREATE SET r.created_at = $ts, r.actor = $actor`,
      { id: d.id, parent_id: d.parent_id, ts, actor },
    );
  }
}

async function applyUpdateAction(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = UpdateActionPayloadSchema.parse(event.payload);
  const setClauses: string[] = ["n.updated_at = $ts", "n.updated_by = $actor"];
  const removeClauses: string[] = [];
  const params: QueryParams = { id: d.id, ts: event.ts, actor: event.actor };
  const fields: Record<string, unknown> = {
    title: d.title,
    kind: d.kind,
    description: d.description,
    acceptance_criteria: d.acceptance_criteria,
    priority: d.priority,
    origin: d.origin,
    roadmap_order: d.roadmap_order,
    deadline: d.deadline,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value === null) {
      removeClauses.push(`n.${key}`);
    } else if (value !== undefined) {
      setClauses.push(`n.${key} = $${key}`);
      params[key] = value as QueryParams[string];
    }
  }
  const removePart = removeClauses.length > 0 ? ` REMOVE ${removeClauses.join(", ")}` : "";
  await ctx.queryRows(graph, `MATCH (n:Action {id: $id}) SET ${setClauses.join(", ")}${removePart}`, params);
}

async function applyUpdateActionStatus(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = UpdateActionStatusPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MATCH (n:Action {id: $id})
     SET n.status = $status,
         n.evidence = CASE WHEN $evidence <> '' THEN $evidence ELSE coalesce(n.evidence, '') END,
         n.status_rationale = $rationale,
         n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      status: d.status,
      evidence: d.evidence ?? "",
      rationale: event.rationale,
      ts: event.ts,
      actor: event.actor,
    },
  );
  if (d.status === "done") {
    await ctx.queryRows(
      graph,
      `MATCH (n:Action {id: $id}) SET n.completed_at = $ts REMOVE n.valid_to`,
      { id: d.id, ts: event.ts },
    );
  } else if (d.status === "obsolete") {
    await ctx.queryRows(
      graph,
      `MATCH (n:Action {id: $id}) SET n.valid_to = $ts REMOVE n.completed_at`,
      { id: d.id, ts: event.ts },
    );
  } else {
    await ctx.queryRows(
      graph,
      `MATCH (n:Action {id: $id}) REMOVE n.completed_at, n.valid_to`,
      { id: d.id },
    );
  }
}

async function applyReparentAction(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = ReparentActionPayloadSchema.parse(event.payload);
  if (d.remove_old_phase_links) {
    await ctx.queryRows(
      graph,
      `MATCH (a:Action {id: $action_id})-[r:PART_OF]->(:Phase) DELETE r`,
      { action_id: d.action_id },
    );
  }
  if (d.remove_old_action_parents) {
    await ctx.queryRows(
      graph,
      `MATCH (a:Action {id: $action_id})-[r:PART_OF]->(:Action) DELETE r`,
      { action_id: d.action_id },
    );
  }
  await ctx.queryRows(
    graph,
    `MATCH (a:Action {id: $action_id}), (p {id: $new_parent_id})
     MERGE (a)-[r:PART_OF]->(p)
     SET r.created_at = $ts, r.actor = $actor, r.rationale = $rationale`,
    {
      action_id: d.action_id,
      new_parent_id: d.new_parent_id,
      ts: event.ts,
      actor: event.actor,
      rationale: event.rationale,
    },
  );
}

async function applyUpsertArtifact(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = ArtifactPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MERGE (n:Artifact {id: $id})
     ON CREATE SET n.created_at = $ts, n.created_by = $actor
     SET n.path = $path, n.kind = $kind, n.gate_status = $gate_status,
         n.status = $status, n.summary = $summary,
         n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      path: d.path,
      kind: d.kind,
      gate_status: d.gate_status,
      status: d.status,
      summary: d.summary ?? "",
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applyUpdateArtifactGate(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = UpdateArtifactGatePayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MATCH (n:Artifact {id: $id})
     SET n.gate_status = $gate_status,
         n.summary = CASE WHEN $summary <> '' THEN $summary ELSE coalesce(n.summary, '') END,
         n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      gate_status: d.gate_status,
      summary: d.summary ?? "",
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applyRecordFinding(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = FindingPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MERGE (n:Finding {id: $id})
     ON CREATE SET n.created_at = $ts, n.created_by = $actor
     SET n.title = $title, n.kind = $kind, n.summary = $summary,
         n.blocking = $blocking, n.resolved = false, n.status = 'open',
         n.source_ref = $source_ref, n.updated_at = $ts, n.updated_by = $actor`,
    {
      id: d.id,
      title: d.title,
      kind: d.kind,
      summary: d.summary,
      blocking: d.blocking,
      source_ref: d.source_ref ?? "",
      ts: event.ts,
      actor: event.actor,
    },
  );
  await ctx.queryRows(
    graph,
    `MATCH (f:Finding {id: $id}), (t {id: $target_id})
     MERGE (f)-[r:DISCOVERED_IN]->(t)
     ON CREATE SET r.created_at = $ts, r.actor = $actor`,
    { id: d.id, target_id: d.target_id, ts: event.ts, actor: event.actor },
  );
}

async function applyResolveFinding(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = ResolveFindingPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MATCH (f:Finding {id: $id})
     SET f.resolved = true, f.status = 'resolved', f.resolution = $resolution,
         f.resolved_at = $ts, f.resolved_by = $actor,
         f.updated_at = $ts, f.updated_by = $actor`,
    {
      id: d.id,
      resolution: d.resolution,
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applyLinkNodes(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = LinkNodesPayloadSchema.parse(event.payload);
  const setParts: string[] = ["r.updated_at = $ts"];
  const params: QueryParams = { src: d.src, dst: d.dst, ts: event.ts, actor: event.actor };
  appendOptionalAssignments(
    "r",
    { reason: d.reason, note: d.note, intent: d.intent, evidence: d.evidence },
    setParts,
    params,
  );
  await ctx.queryRows(
    graph,
    `MATCH (a {id: $src}), (b {id: $dst})
     MERGE (a)-[r:${d.relation}]->(b)
     ON CREATE SET r.created_at = $ts, r.actor = $actor
     SET ${setParts.join(", ")}`,
    params,
  );
}

async function applySupersedeAction(ctx: StoreQueryContext, graph: string, event: GraphEvent): Promise<void> {
  const d = SupersedeActionPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MATCH (n:Action {id: $new_id}), (o:Action {id: $old_id})
     MERGE (n)-[r:SUPERSEDES]->(o)
     SET r.rationale = $rationale, r.effective_at = $ts, r.actor = $actor,
         r.approval_state = 'accepted',
         o.status = 'obsolete', o.valid_to = $ts,
         o.updated_at = $ts, o.updated_by = $actor
     REMOVE o.completed_at`,
    {
      new_id: d.new_action_id,
      old_id: d.old_action_id,
      rationale: event.rationale,
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applyProposeDecisionSupersede(
  ctx: StoreQueryContext,
  graph: string,
  event: GraphEvent,
): Promise<void> {
  const d = ProposeDecisionSupersedePayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MATCH (n:Decision {id: $new_id}), (o:Decision {id: $old_id})
     MERGE (n)-[r:SUPERSEDES]->(o)
     SET r.rationale = $rationale, r.created_at = $ts, r.actor = $actor,
         r.approval_state = 'proposed'`,
    {
      new_id: d.new_decision_id,
      old_id: d.old_decision_id,
      rationale: event.rationale,
      ts: event.ts,
      actor: event.actor,
    },
  );
}

async function applySetGraphMeta(
  ctx: StoreQueryContext,
  graph: string,
  event: GraphEvent,
): Promise<void> {
  const d = SetGraphMetaPayloadSchema.parse(event.payload);
  await ctx.queryRows(
    graph,
    `MERGE (m:_Meta {id: '_meta'}) SET m.kind = $kind, m.updated_at = $ts`,
    { kind: d.kind, ts: event.ts },
  );
}

const APPLIERS: Record<GraphEventOp, OpApplier> = {
  upsert_phase: applyUpsertPhase,
  upsert_constraint: applyUpsertConstraint,
  propose_decision: applyDecisionUpsert,
  seed_decision: applyDecisionUpsert,
  approve_decision: applyApproveDecision,
  upsert_action: applyUpsertAction,
  update_action: applyUpdateAction,
  update_action_status: applyUpdateActionStatus,
  reparent_action: applyReparentAction,
  upsert_artifact: applyUpsertArtifact,
  update_artifact_gate: applyUpdateArtifactGate,
  record_finding: applyRecordFinding,
  resolve_finding: applyResolveFinding,
  link_nodes: applyLinkNodes,
  supersede_action: applySupersedeAction,
  propose_decision_supersede: applyProposeDecisionSupersede,
  set_graph_meta: applySetGraphMeta,
};

export async function applyEventPayload(
  ctx: StoreQueryContext,
  graph: string,
  event: GraphEvent,
): Promise<void> {
  await APPLIERS[event.op](ctx, graph, event);
  await ctx.queryRows(
    graph,
    `MERGE (m:_Meta {id: '_meta'}) SET m.last_seq = $seq, m.updated_at = $ts`,
    { seq: event.seq, ts: event.ts },
  );
}
