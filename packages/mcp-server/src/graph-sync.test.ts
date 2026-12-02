import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GuardrailError, type GraphStore } from "@repo-graphs/core";
import { z } from "zod";
import {
  classifySyncError,
  exportGraphBackup,
  parseGraphSyncRoute,
  parseRestoreRequestBody,
  restoreGraphFromRequest,
} from "./graph-sync.js";

describe("mcp-server graph-sync handlers", () => {
  it("parses valid /graphs/:graph/backup and /restore routes without throwing on malformed encoding", () => {
    expect(parseGraphSyncRoute("/graphs/demo_app/backup")).toEqual({ graph: "demo_app", action: "backup" });
    expect(parseGraphSyncRoute("/graphs/my-proj/restore")).toEqual({ graph: "my-proj", action: "restore" });
    expect(parseGraphSyncRoute("/graphs/%E0%A4%A/backup")).toEqual({ graph: "%E0%A4%A", action: "backup" });
    expect(parseGraphSyncRoute("/graphs/demo_app/other")).toBeUndefined();
    expect(parseGraphSyncRoute("/prefix/graphs/demo_app/backup")).toBeUndefined();
    expect(parseGraphSyncRoute("/graphs/demo_app/backup/extra")).toBeUndefined();
    expect(parseGraphSyncRoute("/health")).toBeUndefined();
    expect(parseGraphSyncRoute("/graphs/a/b/backup")).toBeUndefined();
  });

  it("validates restore request payloads", () => {
    expect(parseRestoreRequestBody({ events_jsonl: "" })).toEqual({ events_jsonl: "", force: false });
    expect(parseRestoreRequestBody({ events_jsonl: "line\n", force: true })).toEqual({
      events_jsonl: "line\n",
      force: true,
    });
    expect(() => parseRestoreRequestBody(null)).toThrow(GuardrailError);
    expect(() => parseRestoreRequestBody("str")).toThrow(/Restore body must be a JSON object/);
    try {
      parseRestoreRequestBody([]);
    } catch (err) {
      expect((err as GuardrailError).code).toBe("INVALID_REQUEST");
    }
    try {
      parseRestoreRequestBody({ force: true });
    } catch (err) {
      expect((err as GuardrailError).code).toBe("INVALID_REQUEST");
      expect((err as GuardrailError).message).toContain("events_jsonl");
    }
  });

  it("syncs FalkorDB and exports canonical backup payload with sha256 under graph lock", async () => {
    const rawEvents = '{"seq":1}\n';
    const ensureSyncMock = vi.fn(async () => ({ replayed: false, last_seq: 1 }));
    const mockStore = {
      db: { list: vi.fn(async () => ["demo"]) },
      withGraphLock: vi.fn(async (_g: string, fn: () => Promise<unknown>) => fn()),
      ensureGraphSyncedUnlocked: ensureSyncMock,
      eventLog: {
        readRawEvents: vi.fn(() => rawEvents),
        getLastSeq: vi.fn(() => 1),
      },
      queryRows: vi.fn(async () => []),
      getDbLastSeq: vi.fn(async () => 1),
    } as unknown as GraphStore;

    await expect(exportGraphBackup(mockStore, "bad name!")).rejects.toThrow();
    const backup = await exportGraphBackup(mockStore, "demo");
    expect(ensureSyncMock).toHaveBeenCalledWith("demo");
    expect(backup.graph).toBe("demo");
    expect(backup.events_jsonl).toBe(rawEvents);
    expect(backup.events_sha256).toBe(crypto.createHash("sha256").update(rawEvents, "utf8").digest("hex"));
    expect(backup.snapshot.graph).toBe("demo");
    expect(backup.snapshot.counts).toEqual({ nodes: 0, edges: 0 });
  });

  it("delegates restoreGraphFromRequest with strict default HTTP policy (allowForce=false, allowNewApprovals=false)", async () => {
    const restoreMock = vi.fn(async () => ({
      status: "restored" as const,
      graph: "demo",
      previous_seq: 0,
      last_seq: 2,
      events_applied: 2,
      forced: false,
    }));
    const mockStore = { restoreGraphFromLog: restoreMock } as unknown as GraphStore;

    await expect(restoreGraphFromRequest(mockStore, "bad name!", { events_jsonl: "" })).rejects.toThrow();
    const res = await restoreGraphFromRequest(mockStore, "demo", { events_jsonl: "x", force: true });
    expect(res.status).toBe("restored");
    expect(restoreMock).toHaveBeenCalledWith("demo", "x", {
      force: true,
      allowForce: false,
      allowNewApprovals: false,
    });

    await restoreGraphFromRequest(
      mockStore,
      "demo",
      { events_jsonl: "x", force: false },
      { allowForce: true, allowNewApprovals: true },
    );
    expect(restoreMock).toHaveBeenLastCalledWith("demo", "x", {
      force: false,
      allowForce: true,
      allowNewApprovals: true,
    });
  });

  it("classifies sync errors into 409, 403, 400, 413, and 500 HTTP responses", () => {
    expect(classifySyncError(new GuardrailError("SERVER_AHEAD", "ahead"))).toEqual({
      status: 409,
      payload: { error: "SERVER_AHEAD", message: "ahead" },
    });
    expect(classifySyncError(new GuardrailError("HISTORY_DIVERGED", "div"))).toEqual({
      status: 409,
      payload: { error: "HISTORY_DIVERGED", message: "div" },
    });
    expect(classifySyncError(new GuardrailError("FORCE_RESTORE_FORBIDDEN", "no force"))).toEqual({
      status: 403,
      payload: { error: "FORCE_RESTORE_FORBIDDEN", message: "no force" },
    });
    expect(classifySyncError(new GuardrailError("APPROVAL_RESTORE_FORBIDDEN", "no approve"))).toEqual({
      status: 403,
      payload: { error: "APPROVAL_RESTORE_FORBIDDEN", message: "no approve" },
    });
    expect(classifySyncError(new GuardrailError("EMPTY_RESTORE_FORBIDDEN", "empty"))).toEqual({
      status: 400,
      payload: { error: "EMPTY_RESTORE_FORBIDDEN", message: "empty" },
    });
    expect(classifySyncError(new GuardrailError("INVALID_EVENT_LOG", "bad"))).toEqual({
      status: 400,
      payload: { error: "INVALID_EVENT_LOG", message: "bad" },
    });

    const zodErr = z.string().min(5).safeParse("x");
    if (!zodErr.success) {
      expect(classifySyncError(zodErr.error).status).toBe(400);
      expect(classifySyncError(zodErr.error).payload.error).toBe("INVALID_REQUEST");
    }

    expect(classifySyncError(new SyntaxError("Unexpected token"))).toEqual({
      status: 400,
      payload: { error: "INVALID_REQUEST", message: "Invalid JSON request body" },
    });
    expect(classifySyncError(new Error("BODY_TOO_LARGE"))).toEqual({
      status: 413,
      payload: { error: "PAYLOAD_TOO_LARGE", message: "Payload too large (max 8 MiB)" },
    });

    expect(classifySyncError(new Error("boom"))).toEqual({
      status: 500,
      payload: { error: "INTERNAL_ERROR", message: "boom" },
    });
    expect(classifySyncError("raw")).toEqual({
      status: 500,
      payload: { error: "INTERNAL_ERROR", message: "raw" },
    });
  });
});
