import { GuardrailError } from "./guardrails.js";
import { GraphEventSchema, GraphNameSchema, type GraphEvent } from "./schema.js";

export type EventLogRelation = "in_sync" | "fast_forward" | "server_ahead" | "diverged";

export interface RestoreGraphOptions {
  force?: boolean;
  allowForce?: boolean;
  allowNewApprovals?: boolean;
}

export interface RestoreGraphResult {
  status: "in_sync" | "restored";
  graph: string;
  previous_seq: number;
  last_seq: number;
  events_applied: number;
  forced: boolean;
}

export interface ClearGraphResult {
  status: "cleared";
  graph: string;
  previous_seq: number;
}

function parseSingleEventLine(line: string, lineNumber: number, expectedGraph: string): GraphEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new GuardrailError(
      "INVALID_EVENT_LOG",
      `Invalid JSON at line ${lineNumber}: ${(err as Error).message}`,
    );
  }
  const checked = GraphEventSchema.safeParse(parsed);
  if (!checked.success) {
    throw new GuardrailError(
      "INVALID_EVENT_LOG",
      `Schema violation at line ${lineNumber}: ${checked.error.message}`,
    );
  }
  if (checked.data.seq !== lineNumber) {
    throw new GuardrailError(
      "INVALID_EVENT_LOG",
      `Event sequence gap at line ${lineNumber}: expected seq ${lineNumber}, got ${checked.data.seq}`,
    );
  }
  if (checked.data.graph !== expectedGraph) {
    throw new GuardrailError(
      "INVALID_EVENT_LOG",
      `Event at line ${lineNumber} belongs to graph '${checked.data.graph}', expected '${expectedGraph}'`,
    );
  }
  return checked.data;
}

export function parseIncomingEventsJsonl(
  rawJsonl: string,
  expectedGraph: string,
): { events: GraphEvent[]; normalizedJsonl: string } {
  GraphNameSchema.parse(expectedGraph);
  const lines = rawJsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const events = lines.map((line, idx) => parseSingleEventLine(line, idx + 1, expectedGraph));
  const normalizedJsonl =
    events.length === 0 ? "" : `${events.map((ev) => JSON.stringify(ev)).join("\n")}\n`;
  return { events, normalizedJsonl };
}

function samePrefixEvents(a: GraphEvent[], b: GraphEvent[], count: number): boolean {
  for (let i = 0; i < count; i++) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) {
      return false;
    }
  }
  return true;
}

export function classifyEventLogRelation(
  existing: GraphEvent[],
  incoming: GraphEvent[],
): EventLogRelation {
  const shared = Math.min(existing.length, incoming.length);
  if (!samePrefixEvents(existing, incoming, shared)) {
    return "diverged";
  }
  if (existing.length === incoming.length) return "in_sync";
  return incoming.length > existing.length ? "fast_forward" : "server_ahead";
}

function isHumanGatedApprovalEvent(ev: GraphEvent): boolean {
  if (ev.op === "approve_decision") return true;
  if (ev.op === "seed_decision") {
    return ev.payload.status !== "proposed";
  }
  if (ev.op === "link_nodes") {
    return ev.payload.approval_state === "accepted" || ev.payload.relation === "SUPERSEDES";
  }
  return false;
}

export function hasNewApprovalEvent(existing: GraphEvent[], incoming: GraphEvent[]): boolean {
  for (let i = 0; i < incoming.length; i++) {
    const ev = incoming[i];
    if (!isHumanGatedApprovalEvent(ev)) continue;
    const prev = existing[i];
    if (!prev || JSON.stringify(prev) !== JSON.stringify(ev)) {
      return true;
    }
  }
  return false;
}

function assertEmptyRestoreAllowed(
  graph: string,
  existingCount: number,
  incomingCount: number,
): void {
  if (incomingCount === 0 && existingCount > 0) {
    throw new GuardrailError(
      "EMPTY_RESTORE_FORBIDDEN",
      `Cannot restore an empty event log over non-empty graph '${graph}'. Use the human-only host CLI (npm run clear -- ${graph} --confirm ${graph}) to intentionally clear a graph.`,
    );
  }
}

function assertHttpRestorePolicy(
  graph: string,
  existing: GraphEvent[],
  incoming: GraphEvent[],
  opts: Required<RestoreGraphOptions>,
): void {
  if (opts.force && !opts.allowForce) {
    throw new GuardrailError(
      "FORCE_RESTORE_FORBIDDEN",
      `Force-restoring graph '${graph}' is blocked over HTTP. Run the human-only host CLI (npm run restore -- ${graph} <events.jsonl> --force).`,
    );
  }
  if (!opts.allowNewApprovals && hasNewApprovalEvent(existing, incoming)) {
    throw new GuardrailError(
      "APPROVAL_RESTORE_FORBIDDEN",
      `Restoring new human-gated ADR approval events (approve_decision, non-proposed seed_decision, or accepted link_nodes) for '${graph}' is blocked over HTTP to preserve human-gated ADR approval. Run the human-only host CLI (npm run restore -- ${graph} <events.jsonl>).`,
    );
  }
}

export function assertRestoreAllowed(
  graph: string,
  relation: EventLogRelation,
  existing: GraphEvent[],
  incoming: GraphEvent[],
  opts?: RestoreGraphOptions,
): void {
  const resolved: Required<RestoreGraphOptions> = {
    force: Boolean(opts?.force),
    allowForce: opts?.allowForce ?? true,
    allowNewApprovals: opts?.allowNewApprovals ?? true,
  };
  assertEmptyRestoreAllowed(graph, existing.length, incoming.length);
  assertHttpRestorePolicy(graph, existing, incoming, resolved);
  if (resolved.force) return;
  if (relation === "server_ahead") {
    throw new GuardrailError(
      "SERVER_AHEAD",
      `Server graph '${graph}' is ahead of local backup (seq ${existing.length} > ${incoming.length}). Run 'kg backup' to pull newer events or use the human host CLI with --force to overwrite server.`,
    );
  }
  if (relation === "diverged") {
    throw new GuardrailError(
      "HISTORY_DIVERGED",
      `Local backup for '${graph}' diverged from server history (server seq ${existing.length} vs local seq ${incoming.length}). Use the human host CLI (npm run restore -- ${graph} <events.jsonl> --force) to replace server state.`,
    );
  }
}
