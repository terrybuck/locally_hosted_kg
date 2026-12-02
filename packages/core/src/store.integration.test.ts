import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GraphStore,
  auditGraph,
  cypherRead,
  exportCanonicalSnapshot,
  getActionContext,
  getChangeLog,
  getDecisionHistory,
  getFrontier,
  getNodeHistory,
  getPendingDecisions,
  parseFalkorUrl,
  searchNodes,
} from "./index.js";

const FALKORDB_URL = process.env.FALKORDB_URL ?? "redis://127.0.0.1:6379";

function uniqueGraph(prefix: string): string {
  return `${prefix}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function deleteGraphIfExists(store: GraphStore, graph: string): Promise<void> {
  const existing = await store.db.list();
  if (existing.includes(graph)) {
    await store.selectGraph(graph).delete();
  }
}

describe("GraphStore FalkorDB integration tests", () => {
  let tmpDir: string;
  let store: GraphStore;
  const createdGraphs: string[] = [];

  function allocGraph(prefix: string): string {
    const g = uniqueGraph(prefix);
    createdGraphs.push(g);
    return g;
  }

  async function requireProps(graph: string, id: string): Promise<Record<string, unknown>> {
    const node = await store.getNodeInfo(graph, id);
    expect(node).not.toBeNull();
    return node!.props;
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-graphs-store-test-"));
    store = await GraphStore.connect({ falkorUrl: FALKORDB_URL, graphsDir: tmpDir });
  });

  afterAll(async () => {
    try {
      for (const g of createdGraphs) {
        await deleteGraphIfExists(store, g);
      }
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("parses FalkorDB / Redis URLs across schemes, ports, and passwords", () => {
    expect(parseFalkorUrl("redis://127.0.0.1:6379")).toEqual({
      host: "127.0.0.1",
      port: 6379,
      password: undefined,
    });
    expect(parseFalkorUrl("falkor://db.local")).toEqual({
      host: "db.local",
      port: 6379,
      password: undefined,
    });
    expect(parseFalkorUrl("falkors://:secret@10.0.0.2:6380")).toEqual({
      host: "10.0.0.2",
      port: 6380,
      password: "secret",
    });
  });

  it("enforces core invariants, preserves fields on upsert, handles action lifecycle, and replays deterministically", async () => {
    const graph = allocGraph("test_core");
    expect(await store.ping()).toBe(true);
    expect(await store.getDbLastSeq(graph)).toBe(0);
    expect(await store.getNodeInfo(graph, "missing:1")).toBeNull();

    await store.commitOp(graph, "test", "create phase mvp", "upsert_phase", {
      id: "phase:mvp",
      name: "MVP",
      order: 1,
      status: "active",
      exit_criteria: ["demo works"],
    });
    await store.commitOp(graph, "test", "create phase 2", "upsert_phase", {
      id: "phase:p2",
      name: "Phase 2",
      order: 2,
      status: "planned",
      exit_criteria: [],
    });
    await store.commitOp(graph, "test", "create constraint", "upsert_constraint", {
      id: "con:1",
      title: "Strict rule",
      rule: "Must pass tests",
      severity: "hard",
      status: "active",
      source_ref: "plan.md",
    });

    await store.commitOp(graph, "agent:1", "create container workstream", "upsert_action", {
      id: "act:ws-voice",
      title: "Voice Workstream",
      kind: "workstream",
      priority: "p0",
      phase_id: "phase:mvp",
    });
    await store.commitOp(graph, "agent:1", "create a1", "upsert_action", {
      id: "act:1",
      title: "Build voice capture",
      kind: "slice",
      description: "Capture mic PCM",
      acceptance_criteria: ["AC1: mic works"],
      priority: "p0",
      origin: "gh:#101",
      phase_id: "phase:mvp",
      parent_id: "act:ws-voice",
    });
    await store.commitOp(graph, "agent:1", "create a2", "upsert_action", {
      id: "act:2",
      title: "Stream transcript to LLM",
      kind: "slice",
      priority: "p0",
      phase_id: "phase:mvp",
      parent_id: "act:ws-voice",
    });
    await store.commitOp(graph, "agent:1", "create a3", "upsert_action", {
      id: "act:3",
      title: "Speak LLM reply via TTS",
      kind: "slice",
      priority: "p1",
      phase_id: "phase:mvp",
      parent_id: "act:ws-voice",
    });

    await store.commitOp(graph, "agent:1", "a2 depends on a1", "link_nodes", {
      src: "act:2",
      dst: "act:1",
      relation: "DEPENDS_ON",
      reason: "needs transcript",
    });
    await store.commitOp(graph, "agent:1", "a3 depends on a2", "link_nodes", {
      src: "act:3",
      dst: "act:2",
      relation: "DEPENDS_ON",
      reason: "needs LLM reply",
    });
    await store.commitOp(graph, "agent:1", "bind constraint", "link_nodes", {
      src: "act:1",
      dst: "con:1",
      relation: "GOVERNED_BY",
      note: "mandatory",
    });

    let frontier = await getFrontier(store, graph, { phase: "phase:mvp" });
    expect(frontier.ready.map((a) => a.id)).toEqual(["act:1"]);
    expect(frontier.ready[0].parent_actions).toEqual(["act:ws-voice"]);
    expect(frontier.ready[0].phases).toEqual(["phase:mvp"]);
    expect(frontier.containers.map((a) => a.id)).toEqual(["act:ws-voice"]);
    expect(frontier.blocked.map((a) => a.id)).toEqual(["act:2", "act:3"]);

    const ctx = await getActionContext(store, graph, "act:1");
    const parentIds = (ctx.parents as Array<{ id: string }>).map((p) => p.id);
    expect(parentIds.filter((id) => id === "phase:mvp").length).toBe(1);

    // Upsert preserves omitted fields
    await store.commitOp(graph, "agent:1", "rename title only", "upsert_action", {
      id: "act:1",
      title: "Build voice capture (refined)",
      kind: "slice",
    });
    const afterUpsert = await requireProps(graph, "act:1");
    expect(afterUpsert.priority).toBe("p0");
    expect(afterUpsert.origin).toBe("gh:#101");
    expect(afterUpsert.description).toBe("Capture mic PCM");
    expect(afterUpsert.acceptance_criteria).toEqual(["AC1: mic works"]);

    // Full partial update_action covering all optional fields
    await store.commitOp(graph, "agent:1", "patch all metadata", "update_action", {
      id: "act:3",
      title: "Stream response output",
      kind: "spike",
      description: "Benchmark output latency",
      acceptance_criteria: ["< 500ms"],
      priority: "p0",
      origin: "gh:#103",
    });
    const act3 = await requireProps(graph, "act:3");
    expect(act3.title).toBe("Stream response output");
    expect(act3.kind).toBe("spike");
    expect(act3.description).toBe("Benchmark output latency");
    expect(act3.acceptance_criteria).toEqual(["< 500ms"]);
    expect(act3.priority).toBe("p0");
    expect(act3.origin).toBe("gh:#103");

    // Status transitions: in_progress -> done (after stale DB wipe) -> preserve evidence on upsert
    await store.commitOp(graph, "agent:1", "start a1", "update_action_status", {
      id: "act:1",
      status: "in_progress",
    });
    expect((await requireProps(graph, "act:1")).completed_at).toBeUndefined();

    await store.selectGraph(graph).delete();
    await store.commitOp(graph, "agent:1", "tests green after db restart", "update_action_status", {
      id: "act:1",
      status: "done",
      evidence: "commit:111aaa; vitest 12/12 passed",
    });
    const doneAct1 = await requireProps(graph, "act:1");
    expect(doneAct1.completed_at).toBeTruthy();
    expect(doneAct1.evidence).toBe("commit:111aaa; vitest 12/12 passed");

    await store.commitOp(graph, "agent:1", "refine done title", "upsert_action", {
      id: "act:1",
      title: "Build voice capture (final)",
      kind: "slice",
    });
    const refinedAct1 = await requireProps(graph, "act:1");
    expect(refinedAct1.status).toBe("done");
    expect(refinedAct1.evidence).toBe("commit:111aaa; vitest 12/12 passed");

    // Supersede action & reparent action
    await store.commitOp(graph, "agent:1", "create replacement", "upsert_action", {
      id: "act:3b",
      title: "New TTS slice",
      kind: "slice",
      phase_id: "phase:mvp",
    });
    await store.commitOp(graph, "agent:1", "replace old tts", "supersede_action", {
      new_action_id: "act:3b",
      old_action_id: "act:3",
    });
    const old3 = await requireProps(graph, "act:3");
    expect(old3.status).toBe("obsolete");
    expect(old3.valid_to).toBeTruthy();

    await store.commitOp(graph, "agent:1", "move 3b to phase 2", "reparent_action", {
      action_id: "act:3b",
      new_parent_id: "phase:p2",
      remove_old_phase_links: true,
      remove_old_action_parents: true,
    });
    const act3bCtx = await getActionContext(store, graph, "act:3b");
    expect((act3bCtx.parents as Array<{ id: string }>).map((p) => p.id)).toEqual(["phase:p2"]);

    await store.commitOp(graph, "agent:1", "mark 3b obsolete", "update_action_status", {
      id: "act:3b",
      status: "obsolete",
    });
    expect((await requireProps(graph, "act:3b")).valid_to).toBeTruthy();
    await store.commitOp(graph, "agent:1", "defer 3b", "update_action_status", {
      id: "act:3b",
      status: "deferred",
    });
    expect((await requireProps(graph, "act:3b")).valid_to).toBeUndefined();

    frontier = await getFrontier(store, graph, { phase: "phase:mvp" });
    expect(frontier.ready.map((a) => a.id)).toEqual(["act:2"]);
    expect(frontier.summary.done).toBe(1);

    const found = await searchNodes(store, graph, { query: "transcript", label: "Action" });
    expect(found.nodes.map((n) => n.id)).toEqual(["act:2"]);

    const audit = await auditGraph(store, graph);
    expect(audit.healthy).toBe(true);
    const ro = await cypherRead(store, graph, "MATCH (a:Action) RETURN count(a) AS cnt");
    expect(ro.rows[0].cnt).toBe(5);

    const events = store.eventLog.readEvents(graph);
    const snapBefore = await exportCanonicalSnapshot(store, graph);
    await store.selectGraph(graph).delete();
    const replayRes = await store.replayGraph(graph);
    expect(replayRes.events_applied).toBe(events.length);
    const snapAfter = await exportCanonicalSnapshot(store, graph);
    expect({ ...snapAfter, generated_at: "" }).toEqual({ ...snapBefore, generated_at: "" });
  });

  it("handles artifacts, findings, decision approvals/rejections, parallel writes, and history queries", async () => {
    const graph = allocGraph("test_gov");
    await store.commitOp(graph, "test", "phase", "upsert_phase", { id: "phase:mvp", name: "MVP", order: 1 });
    await store.commitOp(graph, "agent:1", "action", "upsert_action", {
      id: "act:2",
      title: "Router",
      kind: "slice",
      phase_id: "phase:mvp",
    });
    await store.commitOp(graph, "agent:1", "add artifact", "upsert_artifact", {
      id: "art:mic",
      path: "src/mic.ts",
      kind: "file",
      gate_status: "pass",
      summary: "initial mic",
    });
    await store.commitOp(graph, "agent:1", "re-upsert preserving gate and summary", "upsert_artifact", {
      id: "art:mic",
      path: "src/mic.ts",
      kind: "file",
    });
    const artProps = await requireProps(graph, "art:mic");
    expect(artProps.gate_status).toBe("pass");
    expect(artProps.summary).toBe("initial mic");

    await store.commitOp(graph, "agent:1", "fail gate", "update_artifact_gate", {
      id: "art:mic",
      gate_status: "fail",
      summary: "mutation score dropped",
    });
    expect((await requireProps(graph, "art:mic")).gate_status).toBe("fail");
    await store.commitOp(graph, "agent:1", "pass gate without summary", "update_artifact_gate", {
      id: "art:mic",
      gate_status: "pass",
    });
    expect((await requireProps(graph, "art:mic")).summary).toBe("mutation score dropped");

    await store.commitOp(graph, "agent:1", "link touches", "link_nodes", {
      src: "act:2",
      dst: "art:mic",
      relation: "TOUCHES",
      intent: "modify",
    });
    await store.commitOp(graph, "agent:1", "record finding", "record_finding", {
      id: "find:1",
      title: "Latency spike",
      kind: "benchmark",
      summary: "450ms p95",
      blocking: true,
      target_id: "act:2",
    });
    await store.commitOp(graph, "agent:1", "resolve finding", "resolve_finding", {
      id: "find:1",
      resolution: "switched to streaming",
    });
    expect((await requireProps(graph, "find:1")).resolved).toBe(true);

    // Decisions: seed, propose, supersede, reject, accept
    await store.commitOp(graph, "agent:1", "seed old adr", "seed_decision", {
      id: "dec:1",
      title: "Use old classifier",
      rationale: "initial",
      status: "accepted",
    });
    await store.commitOp(graph, "agent:1", "propose rejected adr", "propose_decision", {
      id: "dec:rej",
      title: "Rejected approach",
      rationale: "bad idea",
    });
    await store.commitOp(graph, "agent:1", "propose supersede by rej", "propose_decision_supersede", {
      new_decision_id: "dec:rej",
      old_decision_id: "dec:1",
    });
    await store.commitOp(graph, "human:cli", "reject dec:rej", "approve_decision", {
      id: "dec:rej",
      decision: "rejected",
      note: "too risky",
    });
    expect((await requireProps(graph, "dec:1")).status).toBe("accepted");

    await store.commitOp(graph, "agent:1", "propose dec:2", "propose_decision", {
      id: "dec:2",
      title: "Use task-type classifier",
      rationale: "cleaner routing",
    });
    await store.commitOp(graph, "agent:1", "propose supersede", "propose_decision_supersede", {
      new_decision_id: "dec:2",
      old_decision_id: "dec:1",
    });
    const pending = await getPendingDecisions(store, graph);
    expect(pending.proposed_decisions.map((d) => d.id)).toEqual(["dec:2"]);
    expect(pending.proposed_supersedes.map((s) => s.new_id)).toEqual(["dec:2"]);

    await store.commitOp(graph, "human:cli", "looks good", "approve_decision", {
      id: "dec:2",
      decision: "accepted",
    });
    expect((await requireProps(graph, "dec:1")).status).toBe("superseded");
    await store.commitOp(graph, "agent:1", "link implements", "link_nodes", {
      src: "act:2",
      dst: "dec:2",
      relation: "IMPLEMENTS",
      evidence: "src/router.ts",
    });

    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        store.commitOp(graph, `worker:${idx}`, `parallel artifact ${idx}`, "upsert_artifact", {
          id: `art:file-${idx}`,
          path: `src/file-${idx}.ts`,
          kind: "file",
        }),
      ),
    );
    const events = store.eventLog.readEvents(graph);
    expect(events[events.length - 1].seq).toBe(events.length);

    const dec1Hist = await getNodeHistory(store, graph, "dec:1", { include_edges: false });
    expect(dec1Hist.lineage.superseded_by.map((d) => d.id).sort()).toEqual(["dec:2", "dec:rej"]);
    expect(
      dec1Hist.timeline.filter((e) => e.op === "decision_superseded").map((e) => e.detail?.superseded_by),
    ).toEqual(["dec:2"]);

    const decHistory = await getDecisionHistory(store, graph);
    expect(decHistory.summary).toMatchObject({ total: 3, accepted: 1, superseded: 1, rejected: 1 });

    const decisionLog = await getChangeLog(store, graph, { scope: "decisions" });
    expect(decisionLog.entries.some((e) => e.op === "approve_decision" && e.target === "dec:2")).toBe(true);
    const implLog = await getChangeLog(store, graph, { scope: "implementation" });
    expect(implLog.entries.some((e) => e.op === "resolve_finding" && e.target === "find:1")).toBe(true);
  });

  it("rejects every invalid mutation with the exact GuardrailError code", async () => {
    const graph = allocGraph("test_guardrails");
    await store.commitOp(graph, "test", "p1", "upsert_phase", { id: "phase:1", name: "P1", order: 1 });
    await store.commitOp(graph, "test", "p2", "upsert_phase", { id: "phase:2", name: "P2", order: 2 });
    await store.commitOp(graph, "test", "a1", "upsert_action", {
      id: "act:1",
      title: "A1",
      kind: "slice",
      phase_id: "phase:1",
    });
    await store.commitOp(graph, "test", "a2", "upsert_action", {
      id: "act:2",
      title: "A2",
      kind: "slice",
      phase_id: "phase:1",
      parent_id: "act:1",
    });
    await store.commitOp(graph, "test", "a1 done", "update_action_status", {
      id: "act:1",
      status: "done",
      evidence: "ok",
    });
    await store.commitOp(graph, "test", "a3", "upsert_action", {
      id: "act:3",
      title: "A3",
      kind: "slice",
      phase_id: "phase:1",
    });
    await store.commitOp(graph, "test", "a3 obsolete", "update_action_status", {
      id: "act:3",
      status: "obsolete",
    });
    await store.commitOp(graph, "test", "art1", "upsert_artifact", {
      id: "art:1",
      path: "a.ts",
      kind: "file",
    });
    await store.commitOp(graph, "test", "dec1", "seed_decision", {
      id: "dec:1",
      title: "D1",
      rationale: "r1",
      status: "accepted",
    });
    await store.commitOp(graph, "test", "dec2", "propose_decision", {
      id: "dec:2",
      title: "D2",
      rationale: "r2",
    });
    await store.commitOp(graph, "test", "dec3", "seed_decision", {
      id: "dec:3",
      title: "D3",
      rationale: "r3",
      status: "rejected",
    });
    await store.commitOp(graph, "test", "sup 2->1", "propose_decision_supersede", {
      new_decision_id: "dec:2",
      old_decision_id: "dec:1",
    });
    await store.commitOp(graph, "human", "accept 2", "approve_decision", {
      id: "dec:2",
      decision: "accepted",
    });

    const expectGuardrail = async (
      op: Parameters<GraphStore["commitOp"]>[3],
      payload: Record<string, unknown>,
      code: string,
    ) => {
      await expect(store.commitOp(graph, "test", "invalid", op, payload)).rejects.toMatchObject({
        name: "GuardrailError",
        code,
      });
    };

    // propose_decision guardrails
    await expectGuardrail("propose_decision", { id: "act:1", title: "X", rationale: "r" }, "LABEL_CONFLICT");
    await expectGuardrail("propose_decision", { id: "dec:2", title: "X", rationale: "r" }, "ACCEPTED_DECISION_IMMUTABLE");
    await expectGuardrail("propose_decision", { id: "dec:1", title: "X", rationale: "r" }, "SUPERSEDED_DECISION_IMMUTABLE");

    // approve_decision guardrails
    await expectGuardrail("approve_decision", { id: "dec:missing", decision: "accepted" }, "NOT_FOUND");
    await expectGuardrail("approve_decision", { id: "act:1", decision: "accepted" }, "NOT_FOUND");
    await expectGuardrail("approve_decision", { id: "dec:1", decision: "accepted" }, "DECISION_ALREADY_SUPERSEDED");

    // upsert_action guardrails
    await expectGuardrail("upsert_action", { id: "phase:1", title: "X", kind: "slice" }, "LABEL_CONFLICT");
    await expectGuardrail(
      "upsert_action",
      { id: "act:1", title: "X", kind: "slice", status: "open" },
      "USE_UPDATE_ACTION_STATUS",
    );
    await expectGuardrail(
      "upsert_action",
      { id: "act:3", title: "X", kind: "slice", status: "open" },
      "USE_UPDATE_ACTION_STATUS",
    );
    await expectGuardrail(
      "upsert_action",
      { id: "act:new", title: "X", kind: "slice", status: "done" },
      "EVIDENCE_REQUIRED",
    );
    await expectGuardrail(
      "upsert_action",
      { id: "act:new", title: "X", kind: "slice", phase_id: "phase:missing" },
      "NOT_FOUND",
    );
    await expectGuardrail(
      "upsert_action",
      { id: "act:new", title: "X", kind: "slice", parent_id: "art:1" },
      "NOT_FOUND",
    );
    await expectGuardrail(
      "upsert_action",
      { id: "act:1", title: "A1", kind: "slice", parent_id: "act:2" },
      "CYCLE_DETECTED",
    );

    // update_action, update_action_status, reparent_action guardrails
    await expectGuardrail("update_action", { id: "act:missing", priority: "p0" }, "NOT_FOUND");
    await expectGuardrail("update_action_status", { id: "act:2", status: "done" }, "EVIDENCE_REQUIRED");
    await expectGuardrail("update_action_status", { id: "act:missing", status: "open" }, "NOT_FOUND");
    await expectGuardrail("reparent_action", { action_id: "act:missing", new_parent_id: "phase:1" }, "NOT_FOUND");
    await expectGuardrail("reparent_action", { action_id: "act:2", new_parent_id: "art:1" }, "NOT_FOUND");
    await expectGuardrail("reparent_action", { action_id: "act:1", new_parent_id: "act:2" }, "CYCLE_DETECTED");

    // artifact & finding guardrails
    await expectGuardrail("upsert_artifact", { id: "act:1", path: "x", kind: "file" }, "LABEL_CONFLICT");
    await expectGuardrail("update_artifact_gate", { id: "art:missing", gate_status: "pass" }, "NOT_FOUND");
    await expectGuardrail(
      "record_finding",
      { id: "find:bad", title: "T", kind: "risk", summary: "S", target_id: "phase:1" },
      "NOT_FOUND",
    );
    await expectGuardrail("resolve_finding", { id: "find:missing", resolution: "fixed" }, "NOT_FOUND");

    // link_nodes guardrails
    await expectGuardrail("link_nodes", { src: "missing", dst: "act:1", relation: "DEPENDS_ON" }, "NOT_FOUND");
    await expectGuardrail("link_nodes", { src: "act:1", dst: "missing", relation: "DEPENDS_ON" }, "NOT_FOUND");
    await expectGuardrail("link_nodes", { src: "phase:1", dst: "act:1", relation: "DEPENDS_ON" }, "INVALID_EDGE_ENDPOINTS");
    await expectGuardrail("link_nodes", { src: "act:1", dst: "act:1", relation: "DEPENDS_ON" }, "SELF_LOOP_FORBIDDEN");
    await expectGuardrail("link_nodes", { src: "dec:2", dst: "dec:3", relation: "SUPERSEDES" }, "USE_DECISION_SUPERSEDE_OP");
    await expectGuardrail("link_nodes", { src: "act:2", dst: "act:1", relation: "SUPERSEDES" }, "USE_ACTION_SUPERSEDE_OP");
    await expectGuardrail("link_nodes", { src: "act:2", dst: "dec:3", relation: "IMPLEMENTS" }, "INVALID_DECISION_TARGET");
    await expectGuardrail("link_nodes", { src: "act:2", dst: "dec:1", relation: "IMPLEMENTS" }, "INVALID_DECISION_TARGET");
    await expectGuardrail("link_nodes", { src: "act:2", dst: "phase:2", relation: "PART_OF" }, "MULTI_PHASE_FORBIDDEN");

    // supersede_action & propose_decision_supersede guardrails
    await expectGuardrail("supersede_action", { new_action_id: "act:missing", old_action_id: "act:2" }, "NOT_FOUND");
    await expectGuardrail("supersede_action", { new_action_id: "act:2", old_action_id: "act:missing" }, "NOT_FOUND");
    await expectGuardrail("supersede_action", { new_action_id: "act:3", old_action_id: "act:2" }, "INVALID_SUPERSEDE_SOURCE");
    await expectGuardrail("propose_decision_supersede", { new_decision_id: "dec:missing", old_decision_id: "dec:2" }, "NOT_FOUND");
    await expectGuardrail("propose_decision_supersede", { new_decision_id: "dec:2", old_decision_id: "dec:missing" }, "NOT_FOUND");
    await expectGuardrail("propose_decision_supersede", { new_decision_id: "dec:2", old_decision_id: "dec:3" }, "INVALID_SUPERSEDE_TARGET");
    await expectGuardrail("propose_decision_supersede", { new_decision_id: "dec:1", old_decision_id: "dec:2" }, "CYCLE_DETECTED");
    await expectGuardrail("propose_decision_supersede", { new_decision_id: "dec:3", old_decision_id: "dec:1" }, "INVALID_SUPERSEDE_TARGET");
  });

  it("handles syncAllOnStartup (replay stale, skip in-sync, isolate corrupt logs) and empty replayGraph", async () => {
    const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-graphs-sync-test-"));
    const syncStore = await GraphStore.connect({ falkorUrl: FALKORDB_URL, graphsDir: syncDir });
    const gStale = allocGraph("test_sync_stale");
    const gGood = allocGraph("test_sync_good");
    const gCorrupt = allocGraph("test_sync_corrupt");
    const gEmpty = allocGraph("test_sync_empty");

    try {
      await syncStore.commitOp(gStale, "test", "seed", "upsert_phase", { id: "phase:1", name: "P1", order: 1 });
      await syncStore.selectGraph(gStale).delete();

      await syncStore.commitOp(gGood, "test", "seed", "upsert_phase", { id: "phase:1", name: "P1", order: 1 });

      fs.mkdirSync(syncStore.eventLog.graphDir(gCorrupt), { recursive: true });
      fs.writeFileSync(syncStore.eventLog.eventsPath(gCorrupt), "{corrupt\n");

      const emptyReplay = await syncStore.replayGraph(gEmpty);
      expect(emptyReplay).toEqual({ graph: gEmpty, events_applied: 0 });

      const syncResults = await syncStore.syncAllOnStartup();
      expect(syncResults.find((r) => r.graph === gStale)).toEqual({
        graph: gStale,
        replayed: true,
        last_seq: 1,
      });
      expect(syncResults.find((r) => r.graph === gGood)).toEqual({
        graph: gGood,
        replayed: false,
        last_seq: 1,
      });
      const corruptRes = syncResults.find((r) => r.graph === gCorrupt);
      expect(corruptRes?.replayed).toBe(false);
      expect(corruptRes?.error).toContain("Invalid JSON");

      // Exercise restoreGraphFromLog: fast_forward, in_sync, SERVER_AHEAD guardrail, and forced restore
      const gRestore = allocGraph("test_restore_log");
      await syncStore.commitOp(gRestore, "test", "seed1", "upsert_phase", { id: "phase:1", name: "P1", order: 1 });
      const raw1 = syncStore.eventLog.readRawEvents(gRestore);
      expect(await syncStore.restoreGraphFromLog(gRestore, raw1)).toEqual({
        status: "in_sync",
        graph: gRestore,
        previous_seq: 1,
        last_seq: 1,
        events_applied: 0,
        forced: false,
      });

      await syncStore.commitOp(gRestore, "test", "seed2", "upsert_phase", { id: "phase:2", name: "P2", order: 2 });
      const raw2 = syncStore.eventLog.readRawEvents(gRestore);
      await expect(syncStore.restoreGraphFromLog(gRestore, raw1)).rejects.toThrow(/ahead/);

      const forcedRes = await syncStore.restoreGraphFromLog(gRestore, raw1, { force: true });
      expect(forcedRes).toEqual({
        status: "restored",
        graph: gRestore,
        previous_seq: 2,
        last_seq: 1,
        events_applied: 1,
        forced: true,
      });
      expect(await syncStore.getDbLastSeq(gRestore)).toBe(1);

      const ffRes = await syncStore.restoreGraphFromLog(gRestore, raw2);
      expect(ffRes).toEqual({
        status: "restored",
        graph: gRestore,
        previous_seq: 1,
        last_seq: 2,
        events_applied: 2,
        forced: false,
      });
      expect(await syncStore.getDbLastSeq(gRestore)).toBe(2);

      // If FalkorDB was wiped while events.jsonl matches, restoreGraphFromLog replays DB
      await syncStore.selectGraph(gRestore).delete();
      expect(await syncStore.getDbLastSeq(gRestore)).toBe(0);
      const recoveredRes = await syncStore.restoreGraphFromLog(gRestore, raw2);
      expect(recoveredRes).toEqual({
        status: "restored",
        graph: gRestore,
        previous_seq: 0,
        last_seq: 2,
        events_applied: 2,
        forced: false,
      });
      expect(await syncStore.getDbLastSeq(gRestore)).toBe(2);

      // Failed mid-replay rolls back events.jsonl and preserves prior DB state
      const badPayloadEvent = JSON.stringify({
        seq: 3,
        ts: "2026-01-01T00:00:00.000Z",
        graph: gRestore,
        actor: "test",
        op: "upsert_phase",
        rationale: "bad payload",
        payload: { invalid: true },
      });
      await expect(syncStore.restoreGraphFromLog(gRestore, `${raw2}${badPayloadEvent}\n`)).rejects.toThrow();
      expect(syncStore.eventLog.readRawEvents(gRestore)).toBe(raw2);
      expect(await syncStore.getDbLastSeq(gRestore)).toBe(2);

      // Failed first-time restore removes partial events.jsonl cleanly
      const gFreshBad = allocGraph("test_restore_fresh_bad");
      const firstBadEvent = JSON.stringify({
        seq: 1,
        ts: "2026-01-01T00:00:00.000Z",
        graph: gFreshBad,
        actor: "test",
        op: "upsert_phase",
        rationale: "bad first",
        payload: { invalid: true },
      });
      await expect(syncStore.restoreGraphFromLog(gFreshBad, `${firstBadEvent}\n`)).rejects.toThrow();
      expect(syncStore.eventLog.readRawEvents(gFreshBad)).toBe("");

      // Empty restore rejected even with force=true; human clearGraph wipes cleanly
      await expect(syncStore.restoreGraphFromLog(gRestore, "", { force: true })).rejects.toThrow(
        /empty event log/i,
      );
      const cleared = await syncStore.clearGraph(gRestore);
      expect(cleared).toEqual({ status: "cleared", graph: gRestore, previous_seq: 2 });
      expect(await syncStore.getDbLastSeq(gRestore)).toBe(0);
      expect(syncStore.eventLog.readRawEvents(gRestore)).toBe("");
    } finally {
      await syncStore.close();
      fs.rmSync(syncDir, { recursive: true, force: true });
    }
  });
});
