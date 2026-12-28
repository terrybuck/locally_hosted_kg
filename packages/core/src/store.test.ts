import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuardrailError } from "./guardrails.js";

interface MockQueryCall {
  kind: "query" | "roQuery";
  cypher: string;
  opts?: { params?: Record<string, unknown> };
}

interface MockDbState {
  connectArgs: Array<Record<string, unknown>>;
  closed: boolean;
  graphs: string[];
  listError: Error | null;
  deletedGraphs: string[];
  calls: MockQueryCall[];
  queryHandler: (kind: "query" | "roQuery", cypher: string, params?: Record<string, unknown>) => { data?: Array<Record<string, unknown>> };
}

const mockState: MockDbState = {
  connectArgs: [],
  closed: false,
  graphs: [],
  listError: null,
  deletedGraphs: [],
  calls: [],
  queryHandler: () => ({ data: [] }),
};

vi.mock("falkordb", () => ({
  FalkorDB: {
    connect: async (opts: Record<string, unknown>) => {
      mockState.connectArgs.push(opts);
      return {
        close: async () => {
          mockState.closed = true;
        },
        list: async () => {
          if (mockState.listError) throw mockState.listError;
          return [...mockState.graphs];
        },
        selectGraph: (name: string) => ({
          delete: async () => {
            mockState.deletedGraphs.push(name);
            mockState.graphs = mockState.graphs.filter((g) => g !== name);
          },
          query: async (cypher: string, optsArg?: { params?: Record<string, unknown> }) => {
            mockState.calls.push({ kind: "query", cypher, opts: optsArg });
            return mockState.queryHandler("query", cypher, optsArg?.params);
          },
          roQuery: async (cypher: string, optsArg?: { params?: Record<string, unknown> }) => {
            mockState.calls.push({ kind: "roQuery", cypher, opts: optsArg });
            return mockState.queryHandler("roQuery", cypher, optsArg?.params);
          },
        }),
      };
    },
  },
}));

import { GraphStore, parseFalkorUrl } from "./store.js";

function resetMockState(): void {
  mockState.connectArgs = [];
  mockState.closed = false;
  mockState.graphs = [];
  mockState.listError = null;
  mockState.deletedGraphs = [];
  mockState.calls = [];
  mockState.queryHandler = () => ({ data: [] });
}

describe("GraphStore pure unit tests", () => {
  let tmpDir: string;

  beforeEach(() => {
    resetMockState();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rg-store-unit-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses falkor/falkors/redis URLs and connects with or without password", async () => {
    expect(parseFalkorUrl("falkor://127.0.0.1")).toEqual({
      host: "127.0.0.1",
      port: 6379,
      password: undefined,
    });
    expect(parseFalkorUrl("falkors://:s3cr3t@db.local:6380")).toEqual({
      host: "db.local",
      port: 6380,
      password: "s3cr3t",
    });

    const s1 = await GraphStore.connect({ falkorUrl: "redis://127.0.0.1:6379", graphsDir: tmpDir });
    expect(mockState.connectArgs[0]).toEqual({ socket: { host: "127.0.0.1", port: 6379 } });
    expect("password" in mockState.connectArgs[0]).toBe(false);
    expect(await s1.ping()).toBe(true);
    mockState.listError = new Error("offline");
    expect(await s1.ping()).toBe(false);
    await s1.close();
    expect(mockState.closed).toBe(true);

    mockState.listError = null;
    await GraphStore.connect({ falkorUrl: "falkor://:pw@127.0.0.1:6390", graphsDir: tmpDir });
    expect(mockState.connectArgs[1]).toEqual({
      socket: { host: "127.0.0.1", port: 6390 },
      password: "pw",
    });
  });

  it("validates graph names, dispatches query/roQuery, and reads db seq & node info", async () => {
    const store = await GraphStore.connect({ falkorUrl: "redis://127.0.0.1:6379", graphsDir: tmpDir });
    expect(() => store.selectGraph("bad graph!")).toThrow();

    mockState.queryHandler = (kind, cypher) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 7 }] };
      if (cypher.includes("RETURN labels(n)")) {
        return { data: [{ labels: ["Unknown", "Action"], props: null }] };
      }
      return kind === "roQuery" ? { data: [{ ro: true }] } : { data: undefined };
    };

    expect(await store.queryRows("g1", "RETURN 1", { a: 1 }, true)).toEqual([{ ro: true }]);
    expect(mockState.calls[0]).toEqual({ kind: "roQuery", cypher: "RETURN 1", opts: { params: { a: 1 } } });

    expect(await store.queryRows("g1", "RETURN 2")).toEqual([]);
    expect(mockState.calls[1]).toEqual({ kind: "query", cypher: "RETURN 2", opts: undefined });

    mockState.calls = [];
    expect(await store.getDbLastSeq("g1")).toBe(7);
    expect(mockState.calls[0].kind).toBe("roQuery");

    mockState.calls = [];
    expect(await store.getNodeInfo("g1", "act:1")).toEqual({ id: "act:1", label: "Action", props: {} });
    expect(mockState.calls[0]).toEqual({
      kind: "roQuery",
      cypher: expect.stringContaining("RETURN labels(n)"),
      opts: { params: { id: "act:1" } },
    });

    mockState.queryHandler = () => ({ data: [] });
    expect(await store.getDbLastSeq("g1")).toBe(0);
    expect(await store.getNodeInfo("g1", "missing")).toBeNull();

    mockState.queryHandler = (_kind, cypher) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: "not-num" }] };
      if (cypher.includes("RETURN labels(n)")) return { data: [{ labels: ["_Meta"], props: {} }] };
      return { data: [] };
    };
    expect(await store.getDbLastSeq("g1")).toBe(0);
    expect(await store.getNodeInfo("g1", "act:1")).toBeNull();

    mockState.queryHandler = () => {
      throw new Error("db error");
    };
    expect(await store.getDbLastSeq("g1")).toBe(0);
    expect(await store.getNodeInfo("g1", "act:1")).toBeNull();
  });

  it("serializes concurrent withGraphLock calls and creates all 6 indexes", async () => {
    const store = await GraphStore.connect({ falkorUrl: "redis://127.0.0.1:6379", graphsDir: tmpDir });
    await expect(store.withGraphLock("bad graph!", async () => 1)).rejects.toThrow();

    const order: string[] = [];
    const p1 = store.withGraphLock("g1", async () => {
      order.push("start1");
      await new Promise((r) => setTimeout(r, 15));
      order.push("end1");
      return 1;
    });
    const p2 = store.withGraphLock("g1", async () => {
      order.push("start2");
      return 2;
    });
    expect(await Promise.all([p1, p2])).toEqual([1, 2]);
    expect(order).toEqual(["start1", "end1", "start2"]);

    let idxCount = 0;
    mockState.queryHandler = () => {
      idxCount += 1;
      if (idxCount === 2) throw new Error("already exists");
      return { data: [] };
    };
    await store.ensureIndexes("g1");
    const indexQueries = mockState.calls.filter((c) => c.cypher.startsWith("CREATE INDEX FOR"));
    expect(indexQueries.map((c) => c.cypher)).toEqual([
      "CREATE INDEX FOR (n:Phase) ON (n.id)",
      "CREATE INDEX FOR (n:Decision) ON (n.id)",
      "CREATE INDEX FOR (n:Constraint) ON (n.id)",
      "CREATE INDEX FOR (n:Action) ON (n.id)",
      "CREATE INDEX FOR (n:Artifact) ON (n.id)",
      "CREATE INDEX FOR (n:Finding) ON (n.id)",
    ]);
  });

  it("replays graphs, syncs on startup, and captures per-graph sync errors", async () => {
    const store = await GraphStore.connect({ falkorUrl: "redis://127.0.0.1:6379", graphsDir: tmpDir });
    store.eventLog.appendEvent({
      seq: 1,
      ts: "2026-01-01T00:00:00.000Z",
      graph: "g_replay",
      actor: "cli:seed",
      op: "upsert_phase",
      rationale: "seed",
      payload: { id: "p:1", name: "P1", order: 1, status: "active", exit_criteria: [] },
    });
    store.eventLog.appendEvent({
      seq: 1,
      ts: "2026-01-01T00:00:00.000Z",
      graph: "g_synced",
      actor: "cli:seed",
      op: "upsert_phase",
      rationale: "seed",
      payload: { id: "p:1", name: "P1", order: 1, status: "active", exit_criteria: [] },
    });
    fs.mkdirSync(path.join(tmpDir, "g_empty"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "g_corrupt"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "g_corrupt", "events.jsonl"), "bad json\n", "utf8");

    mockState.graphs = ["g_replay", "g_empty"];
    let dbSeqMode = 0;
    mockState.queryHandler = (_kind, cypher) => {
      if (cypher.includes("RETURN m.last_seq")) {
        dbSeqMode += 1;
        // g_empty -> dbSeq 5 (logSeq 0 -> must NOT replay!), g_replay -> 0, g_synced -> 1
        if (dbSeqMode === 1) return { data: [{ last_seq: 5 }] };
        if (dbSeqMode === 3) return { data: [{ last_seq: 1 }] };
        return { data: [{ last_seq: 0 }] };
      }
      return { data: [] };
    };

    const synced = await store.syncAllOnStartup();
    expect(synced).toEqual([
      expect.objectContaining({ graph: "g_corrupt", replayed: false, last_seq: 0, error: expect.any(String) }),
      { graph: "g_empty", replayed: false, last_seq: 5 },
      { graph: "g_replay", replayed: true, last_seq: 1 },
      { graph: "g_synced", replayed: false, last_seq: 1 },
    ]);
    expect(mockState.deletedGraphs).toEqual(["g_replay"]);
    expect(mockState.calls.some((c) => c.cypher.includes("MERGE (n:Phase"))).toBe(true);

    // Replaying an empty graph that exists in DB deletes it without calling ensureIndexes
    mockState.calls = [];
    const emptyReplay = await store.replayGraph("g_empty");
    expect(emptyReplay).toEqual({ graph: "g_empty", events_applied: 0 });
    expect(mockState.deletedGraphs).toEqual(["g_replay", "g_empty"]);
    expect(mockState.calls.some((c) => c.cypher.startsWith("CREATE INDEX FOR"))).toBe(false);

    // Replaying a graph not present in DB does not call delete()
    mockState.deletedGraphs = [];
    expect(await store.replayGraph("g_unlisted")).toEqual({ graph: "g_unlisted", events_applied: 0 });
    expect(mockState.deletedGraphs).toEqual([]);
  });

  it("commits ops with index init, cycle detection, sync replay, and apply recovery", async () => {
    const store = await GraphStore.connect({ falkorUrl: "redis://127.0.0.1:6379", graphsDir: tmpDir });
    await expect(store.commitOp("bad graph!", "a:1", "why", "upsert_phase", {})).rejects.toThrow();
    await expect(store.commitOp("g1", "", "why", "upsert_phase", {})).rejects.toThrow();
    await expect(store.commitOp("g1", "a:1", "", "upsert_phase", {})).rejects.toThrow();

    // First commit on fresh graph initializes indexes and writes seq=1
    const ev1 = await store.commitOp("g1", "agent:1", "add phase", "upsert_phase", {
      id: "p:1",
      name: "P1",
      order: 1,
    });
    expect(ev1.seq).toBe(1);
    expect(mockState.calls.some((c) => c.cypher.startsWith("CREATE INDEX FOR"))).toBe(true);
    expect(mockState.calls.some((c) => c.kind === "roQuery" && c.cypher === "RETURN 1 AS ok")).toBe(true);

    // Synced commit (lastSeq === 1 && dbSeq === 1) neither replays nor recreates indexes,
    // and non-acyclic TOUCHES edge skips reverse-path cycle query
    mockState.calls = [];
    mockState.queryHandler = (_kind, cypher, params) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 1 }] };
      if (cypher.includes("RETURN labels(n)")) {
        const isArt = String(params?.id).startsWith("art:");
        return { data: [{ labels: [isArt ? "Artifact" : "Action"], props: { id: params?.id, status: "open" } }] };
      }
      return { data: [] };
    };
    const evTouch = await store.commitOp("g1", "agent:1", "touch", "link_nodes", {
      src: "a:1",
      dst: "art:1",
      relation: "TOUCHES",
    });
    expect(evTouch.seq).toBe(2);
    expect(mockState.calls.some((c) => c.cypher.startsWith("CREATE INDEX FOR"))).toBe(false);
    expect(mockState.calls.some((c) => c.cypher.includes("RETURN count(p) AS cnt"))).toBe(false);

    // Cycle detection on DEPENDS_ON checks roQuery + params + exact error code & message
    mockState.calls = [];
    mockState.queryHandler = (_kind, cypher, params) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 2 }] };
      if (cypher.includes("RETURN labels(n)")) {
        return { data: [{ labels: ["Action"], props: { id: params?.id, status: "open" } }] };
      }
      if (cypher.includes("RETURN count(p) AS cnt")) return { data: [{ cnt: 1 }] };
      return { data: [] };
    };
    try {
      await store.commitOp("g1", "agent:1", "cycle", "link_nodes", {
        src: "a:1",
        dst: "a:2",
        relation: "DEPENDS_ON",
      });
      expect.unreachable("Expected CYCLE_DETECTED");
    } catch (err) {
      expect(err).toBeInstanceOf(GuardrailError);
      expect((err as GuardrailError).code).toBe("CYCLE_DETECTED");
      expect((err as GuardrailError).message).toContain("a:1 -[DEPENDS_ON]-> a:2");
    }
    const revCall = mockState.calls.find((c) => c.cypher.includes("RETURN count(p) AS cnt"));
    expect(revCall).toEqual({
      kind: "roQuery",
      cypher: expect.stringContaining("DEPENDS_ON"),
      opts: { params: { src: "a:1", dst: "a:2" } },
    });

    // Empty reverse-path rows returns 0 and succeeds
    mockState.queryHandler = (_kind, cypher, params) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 2 }] };
      if (cypher.includes("RETURN labels(n)")) {
        return { data: [{ labels: ["Action"], props: { id: params?.id, status: "open" } }] };
      }
      return { data: [] };
    };
    const evDep = await store.commitOp("g1", "agent:1", "dep ok", "link_nodes", {
      src: "a:1",
      dst: "a:2",
      relation: "DEPENDS_ON",
    });
    expect(evDep.seq).toBe(3);

    // Self-loop rejected with SELF_LOOP_FORBIDDEN
    await expect(
      store.commitOp("g1", "agent:1", "self", "link_nodes", {
        src: "a:1",
        dst: "a:1",
        relation: "DEPENDS_ON",
      }),
    ).rejects.toThrow(GuardrailError);

    // Out-of-sync commit (dbSeq=0 !== lastSeq=3) replays before validating, and transient apply error recovers via replay
    mockState.calls = [];
    let failFirstApply = true;
    mockState.queryHandler = (_kind, cypher, params) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 0 }] };
      if (cypher.includes("RETURN labels(n)")) {
        return { data: [{ labels: ["Action"], props: { id: params?.id, status: "open" } }] };
      }
      if (cypher.includes("RETURN count(p) AS cnt")) throw new Error("no graph yet");
      if (cypher.includes("MERGE (a)-[r:DEPENDS_ON]->(b)") && params?.src === "a:2" && failFirstApply) {
        failFirstApply = false;
        throw new Error("transient apply failure");
      }
      return { data: [] };
    };
    const ev4 = await store.commitOp("g1", "agent:1", "recover apply", "link_nodes", {
      src: "a:2",
      dst: "a:3",
      relation: "DEPENDS_ON",
    });
    expect(ev4.seq).toBe(4);
    expect(mockState.calls.filter((c) => c.cypher.includes("MERGE (n:Phase")).length).toBeGreaterThanOrEqual(2);

    // When both apply and recovery replay fail, original apply error is rethrown
    mockState.queryHandler = (_kind, cypher) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 4 }] };
      if (cypher.includes("MERGE (n:Phase")) throw new Error("apply_boom");
      return { data: [] };
    };
    mockState.listError = new Error("replay_boom");
    await expect(
      store.commitOp("g1", "agent:1", "double fail", "upsert_phase", { id: "p:2", name: "P2", order: 2 }),
    ).rejects.toThrow("apply_boom");
  });

  it("commits set_graph_meta and reads graph kind with project fallback", async () => {
    const store = await GraphStore.connect({ falkorUrl: "redis://127.0.0.1:6379", graphsDir: tmpDir });
    mockState.queryHandler = (_kind, cypher) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 0 }] };
      if (cypher.includes("RETURN m.kind")) return { data: [{ kind: "informational" }] };
      return { data: [] };
    };
    const ev = await store.commitOp("kb_graph", "agent:1", "classify kb", "set_graph_meta", {
      kind: "informational",
    });
    expect(ev.op).toBe("set_graph_meta");
    expect(ev.payload).toEqual({ kind: "informational" });
    expect(await store.getDbGraphKind("kb_graph")).toBe("informational");

    mockState.queryHandler = (_kind, cypher) => {
      if (cypher.includes("RETURN m.kind")) return { data: [{ kind: "invalid" }] };
      return { data: [] };
    };
    expect(await store.getDbGraphKind("kb_graph")).toBe("project");

    mockState.queryHandler = () => {
      throw new Error("db error");
    };
    expect(await store.getDbGraphKind("kb_graph")).toBe("project");
  });

  it("emits mutation events on commitOp, restoreGraphFromLog, and clearGraph while isolating listener errors", async () => {
    const store = await GraphStore.connect({ falkorUrl: "redis://127.0.0.1:6379", graphsDir: tmpDir });
    const received: Array<{ type: string; graph: string; seq: number; op?: string; id?: string }> = [];
    const unsubscribe = store.onMutation((ev) => {
      received.push({ type: ev.type, graph: ev.graph, seq: ev.seq, op: ev.op, id: ev.id });
    });
    store.onMutation(() => {
      throw new Error("listener boom");
    });

    mockState.queryHandler = (_kind, cypher) => {
      if (cypher.includes("RETURN m.last_seq")) return { data: [{ last_seq: 0 }] };
      return { data: [] };
    };
    await store.commitOp("live_g", "agent:1", "add phase", "upsert_phase", {
      id: "phase:1",
      name: "P1",
      order: 1,
    });
    expect(received).toEqual([
      { type: "op", graph: "live_g", seq: 1, op: "upsert_phase", id: "phase:1" },
    ]);

    const rawLog = store.eventLog.readRawEvents("live_g");
    await store.clearGraph("live_g");
    expect(received.at(-1)).toEqual({ type: "cleared", graph: "live_g", seq: 0, op: undefined, id: undefined });

    await store.restoreGraphFromLog("live_g", rawLog);
    expect(received.at(-1)).toEqual({ type: "restored", graph: "live_g", seq: 1, op: undefined, id: undefined });

    unsubscribe();
    await store.clearGraph("live_g");
    expect(received).toHaveLength(3);
  });
});
