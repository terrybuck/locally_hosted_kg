import {
  ActorSchema,
  GraphNameSchema,
  GuardrailError,
  NodeIdSchema,
  type GraphStore,
} from "@repo-graphs/core";
import { z } from "zod";
import { classifySyncError } from "./graph-sync.js";

export interface DecisionApprovalRoute {
  graph: string;
  id: string;
}

export const DecisionApprovalBodySchema = z.object({
  decision: z.enum(["accepted", "rejected", "deferred"]),
  actor: ActorSchema.default("human:web"),
  note: z.string().trim().max(2000).optional(),
});

export interface DecisionApprovalResponse {
  graph: string;
  seq: number;
  ts: string;
  op: string;
  id: string;
  decision: "accepted" | "rejected" | "deferred";
  actor: string;
  note?: string;
}

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseDecisionApprovalRoute(pathname: string): DecisionApprovalRoute | undefined {
  const match = /^\/graphs\/([^/]+)\/decisions\/([^/]+)\/approve$/.exec(pathname);
  if (!match) return undefined;
  return {
    graph: safeDecodeSegment(match[1]),
    id: safeDecodeSegment(match[2]),
  };
}

export async function approveDecisionFromRequest(
  store: GraphStore,
  graph: string,
  id: string,
  body: unknown,
): Promise<DecisionApprovalResponse> {
  GraphNameSchema.parse(graph);
  NodeIdSchema.parse(id);
  const parsed = DecisionApprovalBodySchema.parse(body);
  const note = parsed.note || undefined;
  const rationale = note ?? `Human ${parsed.decision} via admin HTTP`;
  const ev = await store.commitOp(graph, parsed.actor, rationale, "approve_decision", {
    id,
    decision: parsed.decision,
    ...(note ? { note } : {}),
  });
  return {
    graph,
    seq: ev.seq,
    ts: ev.ts,
    op: ev.op,
    id,
    decision: parsed.decision,
    actor: parsed.actor,
    ...(note ? { note } : {}),
  };
}

export function classifyApprovalError(err: unknown): {
  status: number;
  payload: { error: string; message: string };
} {
  if (err instanceof GuardrailError) {
    if (err.code === "NOT_FOUND") {
      return { status: 404, payload: { error: err.code, message: err.message } };
    }
    if (err.code === "DECISION_ALREADY_SUPERSEDED") {
      return { status: 409, payload: { error: err.code, message: err.message } };
    }
  }
  return classifySyncError(err);
}
