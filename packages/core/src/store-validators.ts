import { GuardrailError, assertEvidenceForDone } from "./guardrails.js";
import {
  ActionPayloadSchema,
  ApproveDecisionPayloadSchema,
  ArtifactPayloadSchema,
  ConstraintPayloadSchema,
  DecisionPayloadSchema,
  FindingPayloadSchema,
  PhasePayloadSchema,
  ResolveFindingPayloadSchema,
  SetGraphMetaPayloadSchema,
  UpdateActionPayloadSchema,
  UpdateActionStatusPayloadSchema,
  UpdateArtifactGatePayloadSchema,
  type GraphEventOp,
} from "./schema.js";
import type { StoreValidationContext } from "./store-types.js";
import {
  assertNoLabelConflict,
  copyNonEmptyStringPropIfMissing,
  copyStringPropIfMissing,
  lookupExistingForUpsert,
  requireNodeWithLabel,
  requireNodeWithLabels,
} from "./store-validators-common.js";
import {
  validateLinkNodes,
  validateProposeDecisionSupersede,
  validateReparentAction,
  validateSupersedeAction,
} from "./store-validators-links.js";

type OpValidator = (
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

function copyNumberPropIfMissing(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
): void {
  if (target[key] === undefined && typeof source[key] === "number") {
    target[key] = source[key];
  }
}

function preserveExistingActionFields(
  merged: Record<string, unknown>,
  ep: Record<string, unknown>,
): void {
  if (merged.description === undefined && ep.description !== undefined) {
    merged.description = ep.description;
  }
  if (merged.acceptance_criteria === undefined && Array.isArray(ep.acceptance_criteria)) {
    merged.acceptance_criteria = ep.acceptance_criteria;
  }
  copyStringPropIfMissing(merged, ep, "priority");
  copyStringPropIfMissing(merged, ep, "origin");
  copyNonEmptyStringPropIfMissing(merged, ep, "evidence");
  copyNonEmptyStringPropIfMissing(merged, ep, "deadline");
  copyNumberPropIfMissing(merged, ep, "roadmap_order");
}

function mergeExistingActionStatus(
  merged: Record<string, unknown>,
  ep: Record<string, unknown>,
  id: string,
): void {
  if (merged.status === undefined) {
    copyStringPropIfMissing(merged, ep, "status");
    return;
  }
  const locked = ep.status === "done" || ep.status === "obsolete";
  if (merged.status !== ep.status && locked) {
    throw new GuardrailError(
      "USE_UPDATE_ACTION_STATUS",
      `Action ${id} is '${ep.status}'. Use update_action_status explicitly to change its status.`,
    );
  }
}

async function validateProposeDecision(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parsed = DecisionPayloadSchema.parse(rawPayload);
  const existing = await ctx.getNodeInfo(graph, parsed.id);
  assertNoLabelConflict(existing, parsed.id, "Decision");
  if (existing?.props.status === "accepted") {
    throw new GuardrailError(
      "ACCEPTED_DECISION_IMMUTABLE",
      `Decision ${parsed.id} is already accepted. Propose a new Decision and call propose_decision_supersede instead.`,
    );
  }
  if (existing?.props.status === "superseded") {
    throw new GuardrailError(
      "SUPERSEDED_DECISION_IMMUTABLE",
      `Decision ${parsed.id} is already superseded and cannot be re-proposed.`,
    );
  }
  return { ...parsed, status: "proposed" };
}

async function validateApproveDecision(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parsed = ApproveDecisionPayloadSchema.parse(rawPayload);
  const node = await requireNodeWithLabel(
    ctx,
    graph,
    parsed.id,
    "Decision",
    `Decision ${parsed.id} not found`,
  );
  if (node.props.status === "superseded") {
    throw new GuardrailError(
      "DECISION_ALREADY_SUPERSEDED",
      `Decision ${parsed.id} is already superseded and cannot be re-approved`,
    );
  }
  return parsed;
}

async function validateActionParentRefs(
  ctx: StoreValidationContext,
  graph: string,
  id: string,
  phaseId?: string,
  parentId?: string,
): Promise<void> {
  if (phaseId) {
    await requireNodeWithLabel(ctx, graph, phaseId, "Phase", `Phase ${phaseId} not found`);
  }
  if (parentId) {
    await requireNodeWithLabels(
      ctx,
      graph,
      parentId,
      ["Action", "Phase"],
      `Parent ${parentId} must be an existing Action or Phase`,
    );
    await ctx.assertNoCycle(graph, id, parentId, "PART_OF");
  }
}

async function validateUpsertAction(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { idCheck, existing } = await lookupExistingForUpsert(ctx, graph, rawPayload, "Action");
  const mergedInput: Record<string, unknown> = { ...rawPayload };
  if (existing) {
    preserveExistingActionFields(mergedInput, existing.props);
    mergeExistingActionStatus(mergedInput, existing.props, idCheck);
  }

  const parsed = ActionPayloadSchema.parse(mergedInput);
  assertEvidenceForDone(parsed.status, parsed.evidence);
  await validateActionParentRefs(ctx, graph, parsed.id, parsed.phase_id, parsed.parent_id);
  return parsed;
}

async function validateUpsertArtifact(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { existing } = await lookupExistingForUpsert(ctx, graph, rawPayload, "Artifact");
  const mergedInput: Record<string, unknown> = { ...rawPayload };
  if (existing) {
    copyStringPropIfMissing(mergedInput, existing.props, "gate_status");
    copyStringPropIfMissing(mergedInput, existing.props, "summary");
  }
  return ArtifactPayloadSchema.parse(mergedInput);
}

const VALIDATORS: Record<GraphEventOp, OpValidator> = {
  upsert_phase: async (_ctx, _graph, raw) => PhasePayloadSchema.parse(raw),
  upsert_constraint: async (_ctx, _graph, raw) => ConstraintPayloadSchema.parse(raw),
  propose_decision: validateProposeDecision,
  seed_decision: async (_ctx, _graph, raw) => {
    const parsed = DecisionPayloadSchema.parse(raw);
    return { ...parsed, status: parsed.status ?? "accepted" };
  },
  approve_decision: validateApproveDecision,
  upsert_action: validateUpsertAction,
  update_action: async (ctx, graph, raw) => {
    const parsed = UpdateActionPayloadSchema.parse(raw);
    await requireNodeWithLabel(ctx, graph, parsed.id, "Action", `Action ${parsed.id} not found`);
    return parsed;
  },
  update_action_status: async (ctx, graph, raw) => {
    const parsed = UpdateActionStatusPayloadSchema.parse(raw);
    assertEvidenceForDone(parsed.status, parsed.evidence);
    await requireNodeWithLabel(ctx, graph, parsed.id, "Action", `Action ${parsed.id} not found`);
    return parsed;
  },
  reparent_action: validateReparentAction,
  upsert_artifact: validateUpsertArtifact,
  update_artifact_gate: async (ctx, graph, raw) => {
    const parsed = UpdateArtifactGatePayloadSchema.parse(raw);
    await requireNodeWithLabel(ctx, graph, parsed.id, "Artifact", `Artifact ${parsed.id} not found`);
    return parsed;
  },
  record_finding: async (ctx, graph, raw) => {
    const parsed = FindingPayloadSchema.parse(raw);
    await requireNodeWithLabels(
      ctx,
      graph,
      parsed.target_id,
      ["Action", "Artifact"],
      `Finding target ${parsed.target_id} must be an existing Action or Artifact`,
    );
    return parsed;
  },
  resolve_finding: async (ctx, graph, raw) => {
    const parsed = ResolveFindingPayloadSchema.parse(raw);
    await requireNodeWithLabel(ctx, graph, parsed.id, "Finding", `Finding ${parsed.id} not found`);
    return parsed;
  },
  link_nodes: validateLinkNodes,
  supersede_action: validateSupersedeAction,
  propose_decision_supersede: validateProposeDecisionSupersede,
  set_graph_meta: async (_ctx, _graph, raw) => SetGraphMetaPayloadSchema.parse(raw),
};

export function validateEventPayload(
  ctx: StoreValidationContext,
  graph: string,
  op: GraphEventOp,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return VALIDATORS[op](ctx, graph, rawPayload);
}
