import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GraphStore,
  auditGraph,
  cypherRead,
  exportCanonicalSnapshot,
  exportView,
  getActionContext,
  getChangeLog,
  getDecisionHistory,
  getFrontier,
  getNodeHistory,
  getPendingDecisions,
  getPlanTree,
  getSubgraph,
  listGraphs,
  searchNodes,
} from "./index.js";

const FALKORDB_URL = process.env.FALKORDB_URL ?? "redis://127.0.0.1:6379";

function makeGraphId(tag: string): string {
  return `qtest_${tag}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

async function seedViewsFixture(store: GraphStore, graph: string): Promise<void> {
  await store.commitOp(graph, "cli:seed-demo", "phase mvp", "upsert_phase", {
    id: "phase:mvp",
    name: "MVP",
    order: 1,
    status: "active",
    exit_criteria: ["ship"],
  });
  await store.commitOp(graph, "cli:seed-demo", "phase p2", "upsert_phase", {
    id: "phase:p2",
    name: "Phase 2",
    order: 2,
    status: "planned",
  });
  await store.commitOp(graph, "cli:seed-demo", "constraint", "upsert_constraint", {
    id: "con:local",
    title: "Local only",
    rule: "No cloud",
    severity: "hard",
    status: "active",
  });
  await store.commitOp(graph, "cli:seed-demo", "dec acc", "seed_decision", {
    id: "dec:acc",
    title: "Accepted ADR",
    rationale: "good",
    status: "accepted",
  });
  await store.commitOp(graph, "agent:1", "dec prop", "propose_decision", {
    id: "dec:prop",
    title: "Proposed ADR",
    rationale: "needs human",
  });
  await store.commitOp(graph, "agent:1", "dec def", "propose_decision", {
    id: "dec:def",
    title: "Deferred ADR",
    rationale: "later",
  });
  await store.commitOp(graph, "human:cli", "defer adr", "approve_decision", {
    id: "dec:def",
    decision: "deferred",
    note: "post-mvp",
  });
  await store.commitOp(graph, "agent:1", "ws done container", "upsert_action", {
    id: "act:ws-done",
    title: "Completed WS still open",
    kind: "workstream",
    priority: "p2",
    phase_id: "phase:mvp",
  });
  await store.commitOp(graph, "agent:1", "done child", "upsert_action", {
    id: "act:done-child",
    title: "Finished child",
    kind: "slice",
    status: "done",
    evidence: "commit:aaa",
    phase_id: "phase:mvp",
    parent_id: "act:ws-done",
  });
  await store.commitOp(graph, "agent:1", "ready p1", "upsert_action", {
    id: "act:ready",
    title: "Ready task",
    kind: "slice",
    priority: "p1",
    origin: "gh:#10",
    phase_id: "phase:mvp",
  });
  await store.commitOp(graph, "agent:1", "wip bug", "upsert_action", {
    id: "act:wip",
    title: "In progress bug",
    kind: "bug",
    priority: "p0",
    status: "in_progress",
    phase_id: "phase:mvp",
  });
  await store.commitOp(graph, "agent:1", "blocked gate fix", "upsert_action", {
    id: "act:blocked",
    title: "Blocked gate fix",
    kind: "gate_fix",
    priority: "p1",
    phase_id: "phase:mvp",
  });
  await store.commitOp(graph, "agent:1", "deferred task", "upsert_action", {
    id: "act:deferred",
    title: "Deferred task",
    kind: "tech_debt",
    status: "deferred",
    phase_id: "phase:p2",
  });
  await store.commitOp(graph, "agent:1", "orphan task", "upsert_action", {
    id: "act:orphan",
    title: "Orphan without phase",
    kind: "slice",
    priority: "p2",
  });
  await store.commitOp(graph, "agent:1", "blocked depends on dec:prop", "link_nodes", {
    src: "act:blocked",
    dst: "dec:prop",
    relation: "DEPENDS_ON",
    reason: "awaiting adr",
  });
  await store.commitOp(graph, "agent:1", "blocked depends on deferred", "link_nodes", {
    src: "act:blocked",
    dst: "act:deferred",
    relation: "DEPENDS_ON",
    reason: "deadlock dep",
  });
  await store.commitOp(graph, "agent:1", "failing gate artifact", "upsert_artifact", {
    id: "art:gate:mut",
    path: "stryker.config.json",
    kind: "gate",
    gate_status: "fail",
    summary: "below 80%",
  });
  await store.commitOp(graph, "agent:1", "touches failing gate", "link_nodes", {
    src: "act:blocked",
    dst: "art:gate:mut",
    relation: "TOUCHES",
    intent: "fix_gate",
  });
  await store.commitOp(graph, "agent:1", "blocking finding", "record_finding", {
    id: "find:blk",
    title: "Blocker risk",
    kind: "risk",
    summary: "Critical issue",
    blocking: true,
    target_id: "act:blocked",
  });
}

async function seedHistoryFixture(store: GraphStore, graph: string): Promise<void> {
  await store.commitOp(graph, "cli:seed-demo", "p1", "upsert_phase", { id: "phase:1", name: "P1", order: 1 });
  await store.commitOp(graph, "cli:seed-demo", "p2", "upsert_phase", { id: "phase:2", name: "P2", order: 2 });
  await store.commitOp(graph, "agent:alice", "create a1", "upsert_action", {
    id: "act:1",
    title: "A1",
    kind: "slice",
    phase_id: "phase:1",
  });
  await store.commitOp(graph, "agent:alice", "create a2", "upsert_action", {
    id: "act:2",
    title: "A2",
    kind: "slice",
    phase_id: "phase:1",
  });
  await store.commitOp(graph, "agent:bob", "link a2->a1", "link_nodes", {
    src: "act:2",
    dst: "act:1",
    relation: "DEPENDS_ON",
    reason: "order",
  });
  await store.commitOp(graph, "agent:bob", "reparent a1 to p2", "reparent_action", {
    action_id: "act:1",
    new_parent_id: "phase:2",
    remove_old_phase_links: true,
    remove_old_action_parents: false,
  });
  await store.commitOp(graph, "agent:bob", "record finding on a1", "record_finding", {
    id: "find:h1",
    title: "Bug",
    kind: "bug_root_cause",
    summary: "root cause",
    blocking: false,
    target_id: "act:1",
  });
  await store.commitOp(graph, "agent:bob", "resolve finding", "resolve_finding", {
    id: "find:h1",
    resolution: "patched",
  });
  await store.commitOp(graph, "agent:alice", "a2 supersedes a1", "supersede_action", {
    new_action_id: "act:2",
    old_action_id: "act:1",
  });
  await store.commitOp(graph, "agent:alice", "propose d1", "propose_decision", {
    id: "dec:1",
    title: "D1",
    rationale: "r1",
  });
  await store.commitOp(graph, "agent:alice", "propose d2", "propose_decision", {
    id: "dec:2",
    title: "D2",
    rationale: "r2",
  });
  await store.commitOp(graph, "agent:alice", "propose d2 supersedes d1", "propose_decision_supersede", {
    new_decision_id: "dec:2",
    old_decision_id: "dec:1",
  });
  await store.commitOp(graph, "human:cli", "approve d2 with note", "approve_decision", {
    id: "dec:2",
    decision: "accepted",
    note: "approved!",
  });
}

describe("Core queries, views, audit & history integration tests", () => {
  let tmpDir: string;
  let store: GraphStore;
  const viewsGraph = makeGraphId("views");
  const historyGraph = makeGraphId("hist");
  const ghostGraph = makeGraphId("missing");

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-graphs-queries-"));
    store = await GraphStore.connect({ falkorUrl: FALKORDB_URL, graphsDir: tmpDir });
    await seedViewsFixture(store, viewsGraph);
    await seedHistoryFixture(store, historyGraph);
  });

  afterAll(async () => {
    try {
      const existing = await store.db.list();
      for (const g of [viewsGraph, historyGraph, ghostGraph]) {
        if (existing.includes(g)) await store.selectGraph(g).delete();
      }
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("returns clean empty defaults for non-existent graphs", async () => {
    expect((await getFrontier(store, ghostGraph)).summary).toEqual({
      ready: 0,
      in_progress: 0,
      blocked: 0,
      containers: 0,
      done: 0,
      deferred: 0,
      obsolete: 0,
    });
    expect(await searchNodes(store, ghostGraph, { query: "anything" })).toEqual({
      graph: ghostGraph,
      count: 0,
      nodes: [],
    });
    expect(await getPlanTree(store, ghostGraph)).toEqual({
      graph: ghostGraph,
      phases: [],
      unassigned: [],
    });
    expect(await getPendingDecisions(store, ghostGraph)).toEqual({
      graph: ghostGraph,
      proposed_decisions: [],
      proposed_supersedes: [],
    });
    expect((await auditGraph(store, ghostGraph)).healthy).toBe(true);
    expect((await exportCanonicalSnapshot(store, ghostGraph)).counts).toEqual({ nodes: 0, edges: 0 });
    expect((await getDecisionHistory(store, ghostGraph)).summary.total).toBe(0);
    expect((await getNodeHistory(store, ghostGraph, "act:none")).current).toBeNull();
    await expect(getActionContext(store, ghostGraph, "act:none")).rejects.toThrow(/not found/);
  });

  it("computes frontier blockers, counts, and phase/kind/limit filters", async () => {
    const full = await getFrontier(store, viewsGraph);
    expect(full.summary.ready).toBeGreaterThanOrEqual(2);
    expect(full.summary.in_progress).toBe(1);
    expect(full.summary.blocked).toBe(1);
    expect(full.summary.done).toBe(1);
    expect(full.summary.deferred).toBe(1);

    expect(full.blocked[0].id).toBe("act:blocked");
    expect(full.blocked[0].blockers.map((b) => b.kind).sort()).toEqual([
      "blocking_finding",
      "dependency_action",
      "dependency_decision",
    ]);

    const onlyBugs = await getFrontier(store, viewsGraph, { phase: "phase:mvp", kind: "bug", limit: 1 });
    expect(onlyBugs.in_progress.map((a) => a.id)).toEqual(["act:wip"]);
    expect(onlyBugs.ready).toEqual([]);
  });

  it("searches nodes and builds phase plan trees", async () => {
    expect((await searchNodes(store, viewsGraph, { status: "in_progress", limit: 5 })).nodes.map((n) => n.id)).toEqual([
      "act:wip",
    ]);
    expect((await searchNodes(store, viewsGraph, { query: "gh:#10" })).nodes.map((n) => n.id)).toEqual(["act:ready"]);
    expect((await searchNodes(store, viewsGraph, { limit: 3 })).nodes.length).toBe(3);

    const treeOpen = await getPlanTree(store, viewsGraph);
    expect((treeOpen.unassigned as Array<{ id: string }>).map((a) => a.id)).toEqual(["act:orphan"]);
    const treeMvp = await getPlanTree(store, viewsGraph, { phase: "phase:mvp", include_done: true });
    const mvpPhases = treeMvp.phases as Array<{ actions: Array<{ id: string; children: Array<{ id: string }> }> }>;
    expect(mvpPhases.length).toBe(1);
    expect(mvpPhases[0].actions.find((a) => a.id === "act:ws-done")?.children.map((c) => c.id)).toEqual([
      "act:done-child",
    ]);
  });

  it("traverses subgraphs, audits anomalies, lists graphs, and runs parameterized cypherRead", async () => {
    expect((await getSubgraph(store, viewsGraph, "act:nonexistent")).nodes).toEqual([]);
    const subFiltered = await getSubgraph(store, viewsGraph, "act:blocked", 10, ["TOUCHES", "bad-edge"]);
    expect(subFiltered.depth).toBe(4);
    expect((subFiltered.edges as Array<{ type: string }>).every((e) => e.type === "TOUCHES")).toBe(true);
    expect((await getSubgraph(store, viewsGraph, "act:blocked", 0, ["invalid-only"])).depth).toBe(1);

    const audit = await auditGraph(store, viewsGraph, { stale_days: 0 });
    expect(audit.healthy).toBe(false);
    expect(audit.counts.orphan_actions_without_phase).toBe(1);
    expect(audit.counts.deadlocked_actions).toBe(1);
    expect(audit.counts.completed_containers_still_open).toBe(1);
    expect(audit.counts.pending_decisions).toBe(1);
    expect(audit.counts.open_blocking_findings).toBe(1);
    expect(audit.counts.open_actions_on_failing_gates).toBe(1);
    expect(audit.counts.accepted_decisions_without_impl).toBe(1);

    const listed = (await listGraphs(store)).find((g) => g.graph === viewsGraph);
    expect(listed?.in_sync).toBe(true);
    expect(listed?.log_events).toBeGreaterThan(0);

    const ro = await cypherRead(store, viewsGraph, "MATCH (a:Action {id: $id}) RETURN a.title AS title", {
      id: "act:ready",
    });
    expect(ro.row_count).toBe(1);
    expect(ro.rows[0].title).toBe("Ready task");
    await expect(cypherRead(store, viewsGraph, "CREATE (x:Action {id:'bad'}) RETURN x")).rejects.toThrow();
  });

  it("exports all 6 deterministic view projections", async () => {
    for (const view of ["mvp_roadmap", "critical_path", "decisions", "tech_debt", "history", "full"] as const) {
      const exported = await exportView(store, viewsGraph, view);
      expect(exported.graph).toBe(viewsGraph);
      expect(exported.view).toBe(view);
      expect(typeof exported.generated_at).toBe("string");
    }
    const fullView = await exportView(store, viewsGraph, "full");
    expect((fullView.counts as { nodes: number; edges: number }).nodes).toBeGreaterThan(5);
    expect((fullView.counts as { nodes: number; edges: number }).edges).toBeGreaterThan(3);
  });

  it("traces all node history roles, limits, and decision supersession markers", async () => {
    const a1Hist = await getNodeHistory(store, historyGraph, "act:1", { include_edges: true });
    expect(a1Hist.timeline.map((t) => t.role)).toEqual(
      expect.arrayContaining(["subject", "edge_dst", "finding_target", "superseded_by"]),
    );
    expect(a1Hist.timeline.find((t) => t.op === "reparent_action")?.detail).toMatchObject({
      new_parent_id: "phase:2",
    });

    const a1Limited = await getNodeHistory(store, historyGraph, "act:1", { limit: 2 });
    expect(a1Limited.timeline.length).toBe(2);
    expect(a1Limited.event_count).toBe(a1Hist.event_count);

    const p2Hist = await getNodeHistory(store, historyGraph, "phase:2", { include_edges: true });
    expect(p2Hist.timeline.some((t) => t.op === "reparent_action" && t.role === "edge_dst")).toBe(true);
    const p1Hist = await getNodeHistory(store, historyGraph, "phase:1", { include_edges: true });
    expect(p1Hist.timeline.some((t) => t.op === "upsert_action" && t.role === "edge_dst")).toBe(true);
    const a2Hist = await getNodeHistory(store, historyGraph, "act:2", { include_edges: true });
    expect(a2Hist.timeline.some((t) => t.role === "edge_src")).toBe(true);
    expect(a2Hist.timeline.some((t) => t.role === "supersedes")).toBe(true);

    const findHist = await getNodeHistory(store, historyGraph, "find:h1");
    expect(findHist.timeline.some((t) => t.op === "resolve_finding" && t.changes?.some((c) => c.field === "resolution"))).toBe(
      true,
    );
    const d1Hist = await getNodeHistory(store, historyGraph, "dec:1");
    expect(d1Hist.timeline.some((t) => t.op === "propose_decision_supersede" && t.role === "superseded_by")).toBe(true);
    const d2Hist = await getNodeHistory(store, historyGraph, "dec:2");
    expect(d2Hist.timeline.some((t) => t.changes?.some((c) => c.field === "approval_note" && c.after === "approved!"))).toBe(
      true,
    );
  });

  it("filters change logs across scopes, actors, sequences, seeds, and time windows", async () => {
    const planLog = await getChangeLog(store, historyGraph, { scope: "plan", exclude_seed: true });
    expect(planLog.entries.every((e) => e.actor !== "cli:seed-demo")).toBe(true);
    expect(planLog.entries.some((e) => e.target === "act:2 SUPERSEDES act:1")).toBe(true);
    expect(planLog.entries.some((e) => e.target === "act:2 -[DEPENDS_ON]-> act:1")).toBe(true);

    const decLog = await getChangeLog(store, historyGraph, { scope: "decisions" });
    expect(decLog.entries.some((e) => e.target === "dec:2 SUPERSEDES dec:1")).toBe(true);

    const bobLog = await getChangeLog(store, historyGraph, { actor: "BOB", since_seq: 4, limit: 2 });
    expect(bobLog.entries.length).toBe(2);
    expect(bobLog.entries.every((e) => e.actor === "agent:bob" && e.seq > 4)).toBe(true);

    expect((await getChangeLog(store, historyGraph, { since: "2099-01-01T00:00:00.000Z" })).total_matched).toBe(0);
    expect((await getChangeLog(store, historyGraph, { until: "2000-01-01T00:00:00.000Z" })).total_matched).toBe(0);
  });
});
