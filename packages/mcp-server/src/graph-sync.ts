import crypto from "node:crypto";
import {
  GraphNameSchema,
  GuardrailError,
  canonicalizeSnapshot,
  exportCanonicalSnapshot,
  type CanonicalSnapshot,
  type GraphStore,
  type RestoreGraphResult,
} from "@repo-graphs/core";
import { ZodError } from "zod";

export interface GraphBackupPayload {
  graph: string;
  last_seq: number;
  events_sha256: string;
  events_jsonl: string;
  snapshot: CanonicalSnapshot;
}

export interface GraphSyncRoute {
  graph: string;
  action: "backup" | "restore";
}

export function parseGraphSyncRoute(pathname: string): GraphSyncRoute | undefined {
  const match = /^\/graphs\/([^/]+)\/(backup|restore)$/.exec(pathname);
  if (!match) return undefined;
  let graph = match[1];
  try {
    graph = decodeURIComponent(match[1]);
  } catch {
    // Keep raw segment so GraphNameSchema rejects malformed encoding with 400.
  }
  return {
    graph,
    action: match[2] as "backup" | "restore",
  };
}

export function parseRestoreRequestBody(body: unknown): { events_jsonl: string; force: boolean } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new GuardrailError("INVALID_REQUEST", "Restore body must be a JSON object");
  }
  const rec = body as Record<string, unknown>;
  if (typeof rec.events_jsonl !== "string") {
    throw new GuardrailError("INVALID_REQUEST", "Restore body requires string field 'events_jsonl'");
  }
  return { events_jsonl: rec.events_jsonl, force: rec.force === true };
}

export async function exportGraphBackup(
  store: GraphStore,
  graph: string,
): Promise<GraphBackupPayload> {
  GraphNameSchema.parse(graph);
  return store.withGraphLock(graph, async () => {
    await store.ensureGraphSyncedUnlocked(graph);
    const eventsJsonl = store.eventLog.readRawEvents(graph);
    const eventsSha = crypto.createHash("sha256").update(eventsJsonl, "utf8").digest("hex");
    const snapshot = canonicalizeSnapshot(await exportCanonicalSnapshot(store, graph));
    return {
      graph,
      last_seq: snapshot.last_seq,
      events_sha256: eventsSha,
      events_jsonl: eventsJsonl,
      snapshot,
    };
  });
}

export interface RestoreRequestPolicy {
  allowForce?: boolean;
  allowNewApprovals?: boolean;
}

export async function restoreGraphFromRequest(
  store: GraphStore,
  graph: string,
  body: unknown,
  policy?: RestoreRequestPolicy,
): Promise<RestoreGraphResult> {
  GraphNameSchema.parse(graph);
  const { events_jsonl, force } = parseRestoreRequestBody(body);
  return store.restoreGraphFromLog(graph, events_jsonl, {
    force,
    allowForce: policy?.allowForce ?? false,
    allowNewApprovals: policy?.allowNewApprovals ?? false,
  });
}

function guardrailHttpStatus(code: string): number {
  if (code === "SERVER_AHEAD" || code === "HISTORY_DIVERGED") return 409;
  if (code === "FORCE_RESTORE_FORBIDDEN" || code === "APPROVAL_RESTORE_FORBIDDEN") return 403;
  return 400;
}

function classifyBodyOrInternalError(err: unknown): {
  status: number;
  payload: { error: string; message: string };
} {
  if (err instanceof SyntaxError) {
    return {
      status: 400,
      payload: { error: "INVALID_REQUEST", message: "Invalid JSON request body" },
    };
  }
  if (err instanceof Error && err.message === "BODY_TOO_LARGE") {
    return {
      status: 413,
      payload: { error: "PAYLOAD_TOO_LARGE", message: "Payload too large (max 8 MiB)" },
    };
  }
  return {
    status: 500,
    payload: { error: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
  };
}

export function classifySyncError(err: unknown): {
  status: number;
  payload: { error: string; message: string };
} {
  if (err instanceof GuardrailError) {
    return {
      status: guardrailHttpStatus(err.code),
      payload: { error: err.code, message: err.message },
    };
  }
  if (err instanceof ZodError) {
    return {
      status: 400,
      payload: { error: "INVALID_REQUEST", message: err.message },
    };
  }
  return classifyBodyOrInternalError(err);
}
