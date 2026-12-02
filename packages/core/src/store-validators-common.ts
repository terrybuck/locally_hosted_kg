import { GuardrailError } from "./guardrails.js";
import type { NodeLabel } from "./schema.js";
import type { NodeInfo, StoreValidationContext } from "./store-types.js";

export async function requireNodeWithLabel(
  ctx: StoreValidationContext,
  graph: string,
  id: string,
  label: NodeLabel,
  notFoundMessage: string,
): Promise<NodeInfo> {
  const node = await ctx.getNodeInfo(graph, id);
  if (!node || node.label !== label) {
    throw new GuardrailError("NOT_FOUND", notFoundMessage);
  }
  return node;
}

export async function requireNodeWithLabels(
  ctx: StoreValidationContext,
  graph: string,
  id: string,
  allowedLabels: readonly NodeLabel[],
  notFoundMessage: string,
): Promise<NodeInfo> {
  const node = await ctx.getNodeInfo(graph, id);
  if (!node || !allowedLabels.includes(node.label)) {
    throw new GuardrailError("NOT_FOUND", notFoundMessage);
  }
  return node;
}

export function assertNoLabelConflict(existing: NodeInfo | null, id: string, expected: NodeLabel): void {
  if (existing && existing.label !== expected) {
    throw new GuardrailError(
      "LABEL_CONFLICT",
      `Node ${id} already exists with label ${existing.label}, not ${expected}`,
    );
  }
}

export function copyStringPropIfMissing(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
): void {
  if (target[key] === undefined && typeof source[key] === "string") {
    target[key] = source[key];
  }
}

export function copyNonEmptyStringPropIfMissing(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
): void {
  if (target[key] === undefined && typeof source[key] === "string" && source[key].length > 0) {
    target[key] = source[key];
  }
}

export async function lookupExistingForUpsert(
  ctx: StoreValidationContext,
  graph: string,
  rawPayload: Record<string, unknown>,
  expectedLabel: NodeLabel,
): Promise<{ idCheck: string; existing: NodeInfo | null }> {
  const idCheck = typeof rawPayload.id === "string" ? rawPayload.id : "";
  const existing = idCheck ? await ctx.getNodeInfo(graph, idCheck) : null;
  assertNoLabelConflict(existing, idCheck, expectedLabel);
  return { idCheck, existing };
}
