import { GuardrailError, assertValidEdgeEndpoints } from "./guardrails.js";
import {
  LinkNodesPayloadSchema,
  ProposeDecisionSupersedePayloadSchema,
  ReparentActionPayloadSchema,
  SupersedeActionPayloadSchema,
  type NodeLabel,
} from "./schema.js";
import type { NodeInfo, StoreValidationContext } from "./store-types.js";
import { requireNodeWithLabel, requireNodeWithLabels } from "./store-validators-common.js";

function rejectDirectSupersedesLink(srcLabel: NodeLabel): never {
  if (srcLabel === "Decision") {
    throw new GuardrailError(
      "USE_DECISION_SUPERSEDE_OP",
      "Use propose_decision_supersede (and approve_decision) for Decision supersession",
    );
  }
  throw new GuardrailError(
    "USE_ACTION_SUPERSEDE_OP",
    "Use supersede_action for Action supersession so valid_to and obsolete status are set atomically",
  );
}

function assertValidImplementsTarget(dstId: string, dstNode: NodeInfo): void {
  const st = String(dstNode.props.status ?? "");
  if (st === "rejected" || st === "superseded") {
    throw new GuardrailError(
      "INVALID_DECISION_TARGET",
      `Cannot link IMPLEMENTS to Decision ${dstId} with status '${st}'`,
    );
  }
}

async function assertSinglePhaseForAction(
  ctx: StoreValidationContext,
  graph: string,
  src: string,
  dst: string,
): Promise<void> {
  const existingPhases = await ctx.queryRows(
    graph,
    `MATCH (a:Action {id: $src})-[:PART_OF]->(ph:Phase) WHERE ph.id <> $dst RETURN ph.id AS id`,
    { src, dst },
    true,
  );
  if (existingPhases.length > 0) {
    throw new GuardrailError(
      "MULTI_PHASE_FORBIDDEN",
      `Action ${src} is already PART_OF phase ${existingPhases[0].id}. Use reparent_action to move it to ${dst}.`,
    );
  }
}

function isActionToPhasePartOf(relation: string, srcLabel: NodeLabel, dstLabel: NodeLabel): boolean {
  return relation === "PART_OF" && srcLabel === "Action" && dstLabel === "Phase";
}

async function validateLinkRelationRules(
  ctx: StoreValidationContext,
  graph: string,
  relation: string,
  srcNode: NodeInfo,
  dstNode: NodeInfo,
): Promise<void> {
  if (relation === "SUPERSEDES") {
    rejectDirectSupersedesLink(srcNode.label);
  }
  if (relation === "IMPLEMENTS" && dstNode.label === "Decision") {
    assertValidImplementsTarget(dstNode.id, dstNode);
  }
  if (isActionToPhasePartOf(relation, srcNode.label, dstNode.label)) {
    await assertSinglePhaseForAction(ctx, graph, srcNode.id, dstNode.id);
  }
}

export async function validateReparentAction(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parsed = ReparentActionPayloadSchema.parse(rawPayload);
  await requireNodeWithLabel(
    ctx,
    graph,
    parsed.action_id,
    "Action",
    `Action ${parsed.action_id} not found`,
  );
  await requireNodeWithLabels(
    ctx,
    graph,
    parsed.new_parent_id,
    ["Action", "Phase"],
    `Target parent ${parsed.new_parent_id} must be an existing Action or Phase`,
  );
  await ctx.assertNoCycle(graph, parsed.action_id, parsed.new_parent_id, "PART_OF");
  return parsed;
}

export async function validateLinkNodes(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parsed = LinkNodesPayloadSchema.parse(rawPayload);
  const srcNode = await ctx.getNodeInfo(graph, parsed.src);
  if (!srcNode) {
    throw new GuardrailError("NOT_FOUND", `Source node ${parsed.src} not found`);
  }
  const dstNode = await ctx.getNodeInfo(graph, parsed.dst);
  if (!dstNode) {
    throw new GuardrailError("NOT_FOUND", `Destination node ${parsed.dst} not found`);
  }
  assertValidEdgeEndpoints(parsed.relation, srcNode.label, dstNode.label);
  await ctx.assertNoCycle(graph, parsed.src, parsed.dst, parsed.relation);
  await validateLinkRelationRules(ctx, graph, parsed.relation, srcNode, dstNode);
  return parsed;
}

export async function validateSupersedeAction(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parsed = SupersedeActionPayloadSchema.parse(rawPayload);
  await ctx.assertNoCycle(graph, parsed.new_action_id, parsed.old_action_id, "SUPERSEDES");
  const newer = await requireNodeWithLabel(
    ctx,
    graph,
    parsed.new_action_id,
    "Action",
    `New Action ${parsed.new_action_id} not found`,
  );
  await requireNodeWithLabel(
    ctx,
    graph,
    parsed.old_action_id,
    "Action",
    `Old Action ${parsed.old_action_id} not found`,
  );
  if (newer.props.status === "obsolete") {
    throw new GuardrailError(
      "INVALID_SUPERSEDE_SOURCE",
      `Action ${parsed.new_action_id} is obsolete and cannot supersede another Action`,
    );
  }
  return parsed;
}

export async function validateProposeDecisionSupersede(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const parsed = ProposeDecisionSupersedePayloadSchema.parse(rawPayload);
  await ctx.assertNoCycle(graph, parsed.new_decision_id, parsed.old_decision_id, "SUPERSEDES");
  await requireNodeWithLabel(
    ctx,
    graph,
    parsed.new_decision_id,
    "Decision",
    `New Decision ${parsed.new_decision_id} not found`,
  );
  const older = await requireNodeWithLabel(
    ctx,
    graph,
    parsed.old_decision_id,
    "Decision",
    `Old Decision ${parsed.old_decision_id} not found`,
  );
  if (older.props.status === "superseded" || older.props.status === "rejected") {
    throw new GuardrailError(
      "INVALID_SUPERSEDE_TARGET",
      `Decision ${parsed.old_decision_id} is already '${older.props.status}'`,
    );
  }
  return parsed;
}
