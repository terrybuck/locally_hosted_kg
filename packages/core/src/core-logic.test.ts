import { describe, expect, it } from "vitest";
import { GuardrailError } from "./guardrails.js";
import { applyEventPayload } from "./store-appliers.js";
import type { NodeInfo, StoreQueryContext, StoreValidationContext } from "./store-types.js";
import { validateEventPayload } from "./store-validators.js";
import type { GraphEvent } from "./schema.js";
import type { GraphStore } from "./store.js";
import { getFrontier } from "./queries-frontier.js";
import { getPlanTree, searchNodes } from "./queries-plan.js";
import { getNodeHistory } from "./queries-node-history.js";
import { getDecisionHistory } from "./queries-decision-history.js";
import { getChangeLog } from "./queries-changelog.js";
import {
  auditGraph,
  exportCanonicalSnapshot,
  getActionContext,
  getPendingDecisions,
  getSubgraph,
  listGraphs,
} from "./queries-audit.js";
import { cypherRead, exportView } from "./queries.js";

function makeEvent(
  seq: number,
  op: GraphEvent["op"],
  payload: Record<string, unknown>,
  extra?: Partial<GraphEvent>,
): GraphEvent {
  return {
    seq,
    ts: extra?.ts ?? `2026-01-01T00:00:${String(seq).padStart(2, "0")}.000Z`,
    graph: "g1",
    actor: extra?.actor ?? "agent:1",
    op,
    rationale: extra?.rationale ?? "why",
    payload,
  };
}

async function expectGuardrailReject(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Expected GuardrailError(${code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(GuardrailError);
    expect((err as GuardrailError).code).toBe(code);
    expect((err as GuardrailError).message.trim().length).toBeGreaterThan(0);
  }
}

function createFakeValidationCtx(
  nodes: Record<string, NodeInfo>,
  opts?: {
    queryResult?: Array<Record<string, unknown>>;
    cyclePairs?: Set<string>;
  },
): StoreValidationContext {
  return {
    async getNodeInfo(_g, id) {
      return nodes[id] ?? null;
    },
    async queryRows(_g, cypher, _params, readOnly) {
      expect(cypher.trim().length).toBeGreaterThan(0);
      expect(readOnly).toBe(true);
      return opts?.queryResult ?? [];
    },
    async assertNoCycle(_g, src, dst, rel) {
      if (opts?.cyclePairs?.has(`${src}->${dst}:${rel}`)) {
        throw new GuardrailError("CYCLE_DETECTED", `Cycle ${src}->${dst}`);
      }
    },
  };
}

function createFakeStore(config: {
  graphs?: string[];
  logDirs?: string[];
  events?: GraphEvent[];
  nodes?: Record<string, NodeInfo>;
  dbSeq?: number | Record<string, number>;
  recordedQueries?: Array<{ cypher: string; params?: Record<string, unknown>; readOnly?: boolean }>;
  queryHandler?: (cypher: string, params?: Record<string, unknown>, readOnly?: boolean) => Array<Record<string, unknown>>;
}): GraphStore {
  return {
    db: { list: async () => config.graphs ?? ["g1"] },
    eventLog: {
      listGraphDirs: () => config.logDirs ?? ["g1"],
      getLastSeq: () => config.events?.length ?? 0,
      readEvents: () => config.events ?? [],
    },
    getDbLastSeq: async (g: string) =>
      typeof config.dbSeq === "object" ? (config.dbSeq[g] ?? 0) : (config.dbSeq ?? 0),
    getNodeInfo: async (_g: string, id: string) => config.nodes?.[id] ?? null,
    queryRows: async (_g: string, cypher: string, params?: Record<string, unknown>, readOnly?: boolean) => {
      expect(cypher.trim().length).toBeGreaterThan(0);
      expect(readOnly).toBe(true);
      config.recordedQueries?.push({ cypher, params, readOnly });
      return config.queryHandler ? config.queryHandler(cypher, params, readOnly) : [];
    },
  } as unknown as GraphStore;
}

const BASE_NODES: Record<string, NodeInfo> = {
  "phase:1": { id: "phase:1", label: "Phase", props: { name: "P1" } },
  "phase:2": { id: "phase:2", label: "Phase", props: { name: "P2" } },
  "act:open": {
    id: "act:open",
    label: "Action",
    props: {
      status: "open",
      description: "old desc",
      acceptance_criteria: ["ac1"],
      priority: "p0",
      origin: "gh:#1",
      evidence: "ev1",
    },
  },
  "act:done": { id: "act:done", label: "Action", props: { status: "done", evidence: "sha" } },
  "act:obs": { id: "act:obs", label: "Action", props: { status: "obsolete" } },
  "art:1": { id: "art:1", label: "Artifact", props: { gate_status: "pass", summary: "ok" } },
  "dec:prop": { id: "dec:prop", label: "Decision", props: { status: "proposed" } },
  "dec:acc": { id: "dec:acc", label: "Decision", props: { status: "accepted" } },
  "dec:sup": { id: "dec:sup", label: "Decision", props: { status: "superseded" } },
  "dec:rej": { id: "dec:rej", label: "Decision", props: { status: "rejected" } },
  "find:1": { id: "find:1", label: "Finding", props: { status: "open" } },
};

describe("store-validators pure unit tests", () => {
  it("validates node operations, preserves omitted fields, and allows new node creation", async () => {
    const ctx = createFakeValidationCtx(BASE_NODES);

    expect(await validateEventPayload(ctx, "g1", "upsert_phase", { id: "phase:3", name: "P3", order: 3 })).toMatchObject({
      status: "planned",
    });
    expect(await validateEventPayload(ctx, "g1", "upsert_constraint", { id: "con:1", title: "C", rule: "R" })).toMatchObject({
      severity: "hard",
    });
    expect(await validateEventPayload(ctx, "g1", "seed_decision", { id: "dec:new", title: "D", rationale: "r" })).toMatchObject({
      status: "accepted",
    });
    expect(
      await validateEventPayload(ctx, "g1", "seed_decision", { id: "dec:def", title: "D", rationale: "r", status: "deferred" }),
    ).toMatchObject({ status: "deferred" });
    expect(await validateEventPayload(ctx, "g1", "propose_decision", { id: "dec:brandnew", title: "D", rationale: "r" })).toMatchObject({
      status: "proposed",
    });
    expect(await validateEventPayload(ctx, "g1", "propose_decision", { id: "dec:prop", title: "D", rationale: "r" })).toMatchObject({
      status: "proposed",
    });
    expect(await validateEventPayload(ctx, "g1", "approve_decision", { id: "dec:prop", decision: "accepted" })).toMatchObject({
      decision: "accepted",
    });

    // Brand-new action with phase_id and Phase parent_id
    expect(
      await validateEventPayload(ctx, "g1", "upsert_action", {
        id: "act:new",
        title: "New",
        kind: "slice",
        phase_id: "phase:1",
        parent_id: "phase:1",
      }),
    ).toMatchObject({ id: "act:new", status: "open" });

    // Existing action preserves omitted fields & allows keeping status === done
    expect(
      await validateEventPayload(ctx, "g1", "upsert_action", { id: "act:open", title: "New Title", kind: "slice" }),
    ).toMatchObject({
      description: "old desc",
      acceptance_criteria: ["ac1"],
      priority: "p0",
      origin: "gh:#1",
      evidence: "ev1",
      status: "open",
    });
    expect(
      await validateEventPayload(ctx, "g1", "upsert_action", {
        id: "act:done",
        title: "Keep Done",
        kind: "slice",
        status: "done",
        evidence: "sha2",
      }),
    ).toMatchObject({ status: "done", evidence: "sha2" });

    // Brand-new and existing artifact, update_action, update_action_status, finding ops
    expect(await validateEventPayload(ctx, "g1", "upsert_artifact", { id: "art:new", path: "b.ts", kind: "file" })).toMatchObject({
      gate_status: "unknown",
    });
    expect(await validateEventPayload(ctx, "g1", "upsert_artifact", { id: "art:1", path: "a.ts", kind: "file" })).toMatchObject({
      gate_status: "pass",
      summary: "ok",
    });
    expect(await validateEventPayload(ctx, "g1", "update_action", { id: "act:open", priority: "p1" })).toMatchObject({
      id: "act:open",
    });
    expect(
      await validateEventPayload(ctx, "g1", "update_action_status", { id: "act:open", status: "done", evidence: "ok" }),
    ).toMatchObject({ status: "done" });
    expect(
      await validateEventPayload(ctx, "g1", "update_artifact_gate", { id: "art:1", gate_status: "fail" }),
    ).toMatchObject({ gate_status: "fail" });
    expect(
      await validateEventPayload(ctx, "g1", "record_finding", {
        id: "find:2",
        title: "F",
        kind: "risk",
        summary: "S",
        target_id: "act:open",
      }),
    ).toMatchObject({ id: "find:2" });
    expect(
      await validateEventPayload(ctx, "g1", "record_finding", {
        id: "find:3",
        title: "F",
        kind: "risk",
        summary: "S",
        target_id: "art:1",
      }),
    ).toMatchObject({ id: "find:3" });
    expect(await validateEventPayload(ctx, "g1", "resolve_finding", { id: "find:1", resolution: "done" })).toMatchObject({
      id: "find:1",
    });
  });

  it("rejects invalid node upserts, conflicts, immutability, and missing targets with non-empty messages", async () => {
    const ctx = createFakeValidationCtx(BASE_NODES, {
      cyclePairs: new Set(["act:open->act:done:PART_OF"]),
    });

    await expect(validateEventPayload(ctx, "g1", "upsert_action", { id: 123, title: "T", kind: "slice" })).rejects.toThrow();
    await expect(validateEventPayload(ctx, "g1", "upsert_artifact", { id: 123, path: "a", kind: "file" })).rejects.toThrow();

    await expectGuardrailReject(validateEventPayload(ctx, "g1", "propose_decision", { id: "act:open", title: "X", rationale: "r" }), "LABEL_CONFLICT");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "propose_decision", { id: "dec:acc", title: "X", rationale: "r" }), "ACCEPTED_DECISION_IMMUTABLE");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "propose_decision", { id: "dec:sup", title: "X", rationale: "r" }), "SUPERSEDED_DECISION_IMMUTABLE");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "approve_decision", { id: "dec:none", decision: "accepted" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "approve_decision", { id: "dec:sup", decision: "accepted" }), "DECISION_ALREADY_SUPERSEDED");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "upsert_action", { id: "act:done", title: "T", kind: "slice", status: "open" }), "USE_UPDATE_ACTION_STATUS");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "upsert_action", { id: "act:obs", title: "T", kind: "slice", status: "open" }), "USE_UPDATE_ACTION_STATUS");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "upsert_action", { id: "act:new", title: "T", kind: "slice", status: "done" }), "EVIDENCE_REQUIRED");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "upsert_action", { id: "act:new", title: "T", kind: "slice", phase_id: "phase:missing" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "upsert_action", { id: "act:new", title: "T", kind: "slice", parent_id: "art:1" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "upsert_action", { id: "act:open", title: "T", kind: "slice", parent_id: "act:done" }), "CYCLE_DETECTED");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "update_action", { id: "act:missing", priority: "p0" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "update_action_status", { id: "act:open", status: "done" }), "EVIDENCE_REQUIRED");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "update_action_status", { id: "act:missing", status: "open" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "update_artifact_gate", { id: "art:missing", gate_status: "pass" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "record_finding", { id: "f:x", title: "F", kind: "risk", summary: "S", target_id: "phase:1" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(ctx, "g1", "resolve_finding", { id: "find:missing", resolution: "ok" }), "NOT_FOUND");
  });

  it("validates link_nodes, reparent_action, supersede_action, and propose_decision_supersede rules", async () => {
    const busyCtx = createFakeValidationCtx(BASE_NODES, {
      queryResult: [{ id: "phase:1" }],
      cyclePairs: new Set(["act:open->act:done:SUPERSEDES", "dec:prop->dec:acc:SUPERSEDES", "act:open->act:done:PART_OF"]),
    });

    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "link_nodes", { src: "missing", dst: "phase:1", relation: "PART_OF" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "link_nodes", { src: "act:open", dst: "missing", relation: "PART_OF" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "link_nodes", { src: "act:open", dst: "phase:2", relation: "PART_OF" }), "MULTI_PHASE_FORBIDDEN");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "link_nodes", { src: "act:open", dst: "dec:rej", relation: "IMPLEMENTS" }), "INVALID_DECISION_TARGET");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "link_nodes", { src: "act:open", dst: "dec:sup", relation: "IMPLEMENTS" }), "INVALID_DECISION_TARGET");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "link_nodes", { src: "dec:prop", dst: "dec:acc", relation: "SUPERSEDES" }), "CYCLE_DETECTED");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "reparent_action", { action_id: "act:open", new_parent_id: "act:done" }), "CYCLE_DETECTED");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "reparent_action", { action_id: "act:missing", new_parent_id: "phase:1" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(busyCtx, "g1", "reparent_action", { action_id: "act:open", new_parent_id: "art:1" }), "NOT_FOUND");

    const cleanCtx = createFakeValidationCtx(BASE_NODES);
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "link_nodes", { src: "dec:prop", dst: "dec:acc", relation: "SUPERSEDES" }), "USE_DECISION_SUPERSEDE_OP");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "link_nodes", { src: "act:open", dst: "act:done", relation: "SUPERSEDES" }), "USE_ACTION_SUPERSEDE_OP");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "supersede_action", { new_action_id: "act:missing", old_action_id: "act:open" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "supersede_action", { new_action_id: "act:open", old_action_id: "act:missing" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "supersede_action", { new_action_id: "act:obs", old_action_id: "act:open" }), "INVALID_SUPERSEDE_SOURCE");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "propose_decision_supersede", { new_decision_id: "dec:missing", old_decision_id: "dec:acc" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "propose_decision_supersede", { new_decision_id: "dec:prop", old_decision_id: "dec:missing" }), "NOT_FOUND");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "propose_decision_supersede", { new_decision_id: "dec:prop", old_decision_id: "dec:rej" }), "INVALID_SUPERSEDE_TARGET");
    await expectGuardrailReject(validateEventPayload(cleanCtx, "g1", "propose_decision_supersede", { new_decision_id: "dec:prop", old_decision_id: "dec:sup" }), "INVALID_SUPERSEDE_TARGET");

    expect(await validateEventPayload(cleanCtx, "g1", "link_nodes", { src: "act:open", dst: "dec:acc", relation: "IMPLEMENTS" })).toMatchObject({ relation: "IMPLEMENTS" });
    expect(await validateEventPayload(cleanCtx, "g1", "link_nodes", { src: "act:open", dst: "phase:2", relation: "PART_OF" })).toMatchObject({ relation: "PART_OF" });
    expect(await validateEventPayload(cleanCtx, "g1", "reparent_action", { action_id: "act:open", new_parent_id: "act:done" })).toMatchObject({ new_parent_id: "act:done" });
    expect(await validateEventPayload(cleanCtx, "g1", "supersede_action", { new_action_id: "act:open", old_action_id: "act:done" })).toMatchObject({ old_action_id: "act:done" });
    expect(await validateEventPayload(cleanCtx, "g1", "propose_decision_supersede", { new_decision_id: "dec:prop", old_decision_id: "dec:acc" })).toMatchObject({ old_decision_id: "dec:acc" });
  });
});

describe("store-appliers pure unit tests", () => {
  it("emits exact Cypher queries and parameter values for every event op", async () => {
    const calls: Array<{ cypher: string; params?: Record<string, unknown> }> = [];
    const ctx: StoreQueryContext = {
      async queryRows(_g, cypher, params) {
        calls.push({ cypher, params: params as Record<string, unknown> | undefined });
        return [];
      },
    };

    const runOne = async (ev: GraphEvent) => {
      calls.length = 0;
      await applyEventPayload(ctx, "g1", ev);
      const meta = calls[calls.length - 1];
      expect(meta.cypher).toContain("MERGE (m:_Meta {id: '_meta'}) SET m.last_seq = $seq");
      expect(meta.params).toEqual({ seq: ev.seq, ts: ev.ts });
      return calls.slice(0, -1);
    };

    const phaseCalls = await runOne(makeEvent(1, "upsert_phase", { id: "phase:1", name: "P1", order: 1 }));
    expect(phaseCalls[0].cypher).toContain("MERGE (n:Phase {id: $id})");
    expect(phaseCalls[0].params).toMatchObject({ id: "phase:1", name: "P1", order: 1, status: "planned", exit_criteria: [] });

    const conCalls = await runOne(makeEvent(2, "upsert_constraint", { id: "con:1", title: "C1", rule: "R1" }));
    expect(conCalls[0].cypher).toContain("MERGE (n:Constraint {id: $id})");
    expect(conCalls[0].params).toMatchObject({ id: "con:1", title: "C1", rule: "R1", source_ref: "" });

    const propDecCalls = await runOne(makeEvent(3, "propose_decision", { id: "dec:1", title: "D1", rationale: "r" }));
    expect(propDecCalls[0].cypher).toContain("MERGE (n:Decision {id: $id})");
    expect(propDecCalls[0].params).toMatchObject({ id: "dec:1", status: "proposed", source_ref: "" });

    const seedDecCalls = await runOne(makeEvent(4, "seed_decision", { id: "dec:2", title: "D2", rationale: "r", source_ref: "gh:#2" }));
    expect(seedDecCalls[0].params).toMatchObject({ id: "dec:2", status: "accepted", source_ref: "gh:#2" });

    const accCalls = await runOne(makeEvent(5, "approve_decision", { id: "dec:1", decision: "accepted" }));
    expect(accCalls).toHaveLength(2);
    expect(accCalls[0].params).toMatchObject({ decision: "accepted", note: "why" });
    expect(accCalls[1].cypher).toContain("old.status = 'superseded'");

    const rejCalls = await runOne(makeEvent(6, "approve_decision", { id: "dec:2", decision: "rejected", note: "no" }));
    expect(rejCalls).toHaveLength(2);
    expect(rejCalls[0].params).toMatchObject({ decision: "rejected", note: "no" });
    expect(rejCalls[1].cypher).toContain("SET r.approval_state = 'rejected'");

    const defCalls = await runOne(makeEvent(7, "approve_decision", { id: "dec:2", decision: "deferred" }));
    expect(defCalls).toHaveLength(1);

    const actCalls = await runOne(
      makeEvent(8, "upsert_action", { id: "act:1", title: "A1", kind: "slice", phase_id: "phase:1", parent_id: "act:ws" }),
    );
    expect(actCalls).toHaveLength(4);
    expect(actCalls[0].cypher).toContain("MERGE (n:Action {id: $id})");
    expect(actCalls[1].cypher).toContain("DELETE old");
    expect(actCalls[2].cypher).toContain("MERGE (a)-[r:PART_OF]->(ph)");
    expect(actCalls[3].cypher).toContain("MERGE (a)-[r:PART_OF]->(par)");

    const updCalls = await runOne(
      makeEvent(9, "update_action", { id: "act:1", title: "A1b", kind: "bug", description: "d", acceptance_criteria: ["a"], priority: "p0", origin: "o" }),
    );
    expect(updCalls[0].cypher).toContain("n.title = $title");
    expect(updCalls[0].cypher).toContain("n.priority = $priority");
    expect(updCalls[0].params).toMatchObject({ title: "A1b", kind: "bug", description: "d", priority: "p0", origin: "o" });

    const doneCalls = await runOne(makeEvent(10, "update_action_status", { id: "act:1", status: "done", evidence: "ok" }));
    expect(doneCalls[0].params).toMatchObject({ status: "done", evidence: "ok", rationale: "why" });
    expect(doneCalls[1].cypher).toContain("SET n.completed_at = $ts REMOVE n.valid_to");

    const obsCalls = await runOne(makeEvent(11, "update_action_status", { id: "act:1", status: "obsolete" }));
    expect(obsCalls[0].params).toMatchObject({ evidence: "" });
    expect(obsCalls[1].cypher).toContain("SET n.valid_to = $ts REMOVE n.completed_at");

    const openCalls = await runOne(makeEvent(12, "update_action_status", { id: "act:1", status: "open" }));
    expect(openCalls[1].cypher).toContain("REMOVE n.completed_at, n.valid_to");

    const repBoth = await runOne(
      makeEvent(13, "reparent_action", { action_id: "act:1", new_parent_id: "phase:1", remove_old_phase_links: true, remove_old_action_parents: true }),
    );
    expect(repBoth).toHaveLength(3);
    expect(repBoth[0].cypher).toContain("-[r:PART_OF]->(:Phase) DELETE r");
    expect(repBoth[1].cypher).toContain("-[r:PART_OF]->(:Action) DELETE r");
    expect(repBoth[2].cypher).toContain("MERGE (a)-[r:PART_OF]->(p)");

    const repNone = await runOne(
      makeEvent(14, "reparent_action", { action_id: "act:1", new_parent_id: "phase:1", remove_old_phase_links: false, remove_old_action_parents: false }),
    );
    expect(repNone).toHaveLength(1);

    const artCalls = await runOne(makeEvent(15, "upsert_artifact", { id: "art:1", path: "a.ts", kind: "file" }));
    expect(artCalls[0].cypher).toContain("MERGE (n:Artifact {id: $id})");
    expect(artCalls[0].params).toMatchObject({ id: "art:1", summary: "" });

    const gateCalls = await runOne(makeEvent(16, "update_artifact_gate", { id: "art:1", gate_status: "pass", summary: "ok" }));
    expect(gateCalls[0].cypher).toContain("SET n.gate_status = $gate_status");
    expect(gateCalls[0].params).toMatchObject({ gate_status: "pass", summary: "ok" });

    const findCalls = await runOne(makeEvent(17, "record_finding", { id: "find:1", title: "F1", kind: "risk", summary: "S", target_id: "act:1" }));
    expect(findCalls).toHaveLength(2);
    expect(findCalls[0].cypher).toContain("MERGE (n:Finding {id: $id})");
    expect(findCalls[1].cypher).toContain("MERGE (f)-[r:DISCOVERED_IN]->(t)");

    const resCalls = await runOne(makeEvent(18, "resolve_finding", { id: "find:1", resolution: "fixed" }));
    expect(resCalls[0].cypher).toContain("SET f.resolved = true");
    expect(resCalls[0].params).toMatchObject({ id: "find:1", resolution: "fixed" });

    const linkCalls = await runOne(
      makeEvent(19, "link_nodes", { src: "act:1", dst: "art:1", relation: "TOUCHES", reason: "r", note: "n", intent: "modify", evidence: "e" }),
    );
    expect(linkCalls[0].cypher).toContain("MERGE (a)-[r:TOUCHES]->(b)");
    expect(linkCalls[0].params).toMatchObject({ reason: "r", note: "n", intent: "modify", evidence: "e" });

    const supActCalls = await runOne(makeEvent(20, "supersede_action", { new_action_id: "act:2", old_action_id: "act:1" }));
    expect(supActCalls[0].cypher).toContain("o.status = 'obsolete'");
    expect(supActCalls[0].params).toMatchObject({ new_id: "act:2", old_id: "act:1" });

    const supDecCalls = await runOne(makeEvent(21, "propose_decision_supersede", { new_decision_id: "dec:2", old_decision_id: "dec:1" }));
    expect(supDecCalls[0].cypher).toContain("r.approval_state = 'proposed'");
    expect(supDecCalls[0].params).toMatchObject({ new_id: "dec:2", old_id: "dec:1" });
  });
});

describe("queries pure unit tests", () => {
  it("computes frontier buckets, unlocks tiebreak, filters, and empty-graph defaults", async () => {
    const emptyStore = createFakeStore({ graphs: [] });
    const emptyFrontier = await getFrontier(emptyStore, "g1");
    expect(emptyFrontier.graph).toBe("g1");
    expect(emptyFrontier.summary).toEqual({
      ready: 0,
      in_progress: 0,
      blocked: 0,
      containers: 0,
      done: 0,
      deferred: 0,
      obsolete: 0,
    });
    expect([
      emptyFrontier.ready,
      emptyFrontier.in_progress,
      emptyFrontier.blocked,
      emptyFrontier.containers,
    ]).toEqual([[], [], [], []]);

    const store = createFakeStore({
      queryHandler: (cypher) => {
        if (cypher.includes("MATCH (a:Action)\n")) {
          return [
            { id: "a:r2", title: null, kind: null, priority: null, status: null, origin: null, phases: ["p:1", ""], parent_actions: ["z", "a", ""], open_children_count: 0, superseded_by_count: 0 },
            { id: "a:r1", title: "Unlocks many", kind: "slice", priority: "p2", status: "open", origin: "gh", phases: ["p:1"], parent_actions: ["ws:1"], open_children_count: 0, superseded_by_count: 0 },
            { id: "a:ws", title: "WS", kind: "workstream", priority: "p0", status: "open", phases: ["p:1"], parent_actions: [], open_children_count: 2, superseded_by_count: 0 },
            { id: "a:wip", title: "WIP", kind: "bug", priority: "p0", status: "in_progress", phases: ["p:1"], parent_actions: [], open_children_count: 0, superseded_by_count: 0 },
            { id: "a:blk", title: "Blocked", kind: "slice", priority: "p1", status: "open", phases: ["p:1"], parent_actions: [], open_children_count: 0, superseded_by_count: 0 },
            { id: "a:other", title: "Other phase", kind: "slice", priority: "p1", status: "open", phases: ["p:2"], parent_actions: [], open_children_count: 0, superseded_by_count: 0 },
            { id: "a:done", status: "done", phases: ["p:1"] },
            { id: "a:def", status: "deferred", phases: ["p:1"] },
            { id: "a:obs", status: "obsolete", phases: ["p:1"] },
            { id: "a:sup", status: "open", phases: ["p:1"], superseded_by_count: 1 },
          ];
        }
        if (cypher.includes("DEPENDS_ON")) {
          return [
            { action_id: "a:blk", dep_id: "a:r1", dep_title: null, dep_status: "open", dep_labels: ["Action"] },
            { action_id: "a:blk", dep_id: "d:1", dep_title: null, dep_status: "proposed", dep_labels: ["Decision"] },
            { action_id: "a:r2", dep_id: "d:acc", dep_title: "Acc", dep_status: "accepted", dep_labels: ["Decision"] },
            { action_id: "a:r2", dep_id: "a:done", dep_title: "Done", dep_status: "done", dep_labels: ["Action"] },
          ];
        }
        return [{ action_id: "a:blk", finding_id: "f:1", finding_title: null, finding_status: null }];
      },
    });

    const res = await getFrontier(store, "g1", { phase: "p:1" });
    expect(res.summary).toEqual({
      ready: 2,
      in_progress: 1,
      blocked: 1,
      containers: 1,
      done: 1,
      deferred: 1,
      obsolete: 2,
    });
    expect(res.ready.map((a) => a.id)).toEqual(["a:r1", "a:r2"]);
    expect(res.ready[0].unlocks_count).toBe(1);
    expect(res.ready[1].parent_actions).toEqual(["a", "z"]);
    expect(res.ready[1].phases).toEqual(["p:1"]);
    expect(res.blocked[0].blockers).toEqual([
      { id: "a:r1", kind: "dependency_action", title: "a:r1", status: "open" },
      { id: "d:1", kind: "dependency_decision", title: "d:1", status: "proposed" },
      { id: "f:1", kind: "blocking_finding", title: "f:1", status: "open" },
    ]);
    expect((await getFrontier(store, "g1", { kind: "bug", limit: 1 })).in_progress).toHaveLength(1);
  });

  it("handles searchNodes and getPlanTree filters, sorting, and empty-graph defaults", async () => {
    const emptyStore = createFakeStore({ graphs: [] });
    expect(await searchNodes(emptyStore, "g1", {})).toEqual({ graph: "g1", count: 0, nodes: [] });
    expect(await getPlanTree(emptyStore, "g1")).toEqual({ graph: "g1", phases: [], unassigned: [] });
    await expect(searchNodes(emptyStore, "bad graph!", {})).rejects.toThrow();

    const queries: Array<{ cypher: string }> = [];
    const store = createFakeStore({
      recordedQueries: queries,
      queryHandler: (cypher) => {
        if (cypher.includes("coalesce(n.description")) {
          return [
            { id: "n:2", labels: ["Action"], title: "Beta", status: "open", kind: "slice", origin: "gh:#2", body: "needle" },
            { id: "n:1", labels: ["Phase"], title: "Alpha", status: "active", kind: "", origin: "", body: "" },
          ];
        }
        if (cypher.includes("MATCH (p:Phase)")) {
          return [
            { id: "p:1", name: "P1", order: 1, status: "active", exit_criteria: null },
            { id: "p:2", name: "P2", order: 2, status: "planned", exit_criteria: ["c1"] },
          ];
        }
        return [
          { id: "a:2", title: "Low", kind: "slice", status: "open", priority: "p2", direct_parents: ["p:1"] },
          { id: "a:1", title: "High", kind: "workstream", status: "open", priority: "p0", direct_parents: ["p:1"] },
          { id: "a:child", title: "Child", kind: "slice", status: "open", priority: "p1", direct_parents: ["a:1"] },
          { id: "a:orphan", title: "Orphan", kind: "slice", status: "open", priority: "p2", direct_parents: null },
          { id: "a:done", title: "Done", kind: "slice", status: "done", priority: "p1", direct_parents: ["p:1"] },
          { id: "a:obs", title: "Obs", kind: "slice", status: "obsolete", priority: "p1", direct_parents: ["p:1"] },
        ];
      },
    });

    const searched = await searchNodes(store, "g1", { query: "  NEEDLE  ", label: "Action", status: "open", limit: 1 });
    expect(queries[0].cypher).toContain("MATCH (n:Action)");
    expect(searched.nodes).toEqual([{ id: "n:2", label: "Action", title: "Beta", status: "open", kind: "slice", origin: "gh:#2" }]);

    const allNodes = await searchNodes(store, "g1", { limit: 1 });
    expect(allNodes.count).toBe(2);
    expect(allNodes.nodes.map((n) => n.id)).toEqual(["n:1"]);

    const treeOpen = await getPlanTree(store, "g1", { phase: "p:1", include_done: false });
    expect((treeOpen.unassigned as Array<{ id: string }>).map((x) => x.id)).toEqual(["a:orphan"]);
    const phasesOpen = treeOpen.phases as Array<{ id: string; exit_criteria: string[]; actions: Array<{ id: string; children: Array<{ id: string }> }> }>;
    expect(phasesOpen).toHaveLength(1);
    expect(phasesOpen[0].exit_criteria).toEqual([]);
    expect(phasesOpen[0].actions.map((a) => a.id)).toEqual(["a:1", "a:2"]);
    expect(phasesOpen[0].actions[0].children.map((c) => c.id)).toEqual(["a:child"]);

    const treeAll = await getPlanTree(store, "g1", { include_done: true });
    const p1All = (treeAll.phases as Array<{ id: string; actions: Array<{ id: string }> }>)[0];
    expect(p1All.actions.map((a) => a.id)).toContain("a:done");
    expect(p1All.actions.map((a) => a.id)).toContain("a:obs");
  });

  it("checks auditGraph health criticality, listGraphs, getSubgraph, getActionContext, exportView, and cypherRead", async () => {
    const emptyQueries: Array<{ cypher: string; params?: Record<string, unknown> }> = [];
    const emptyStore = createFakeStore({ graphs: [], recordedQueries: emptyQueries });

    const emptyAudit = await auditGraph(emptyStore, "g1");
    expect(emptyAudit.graph).toBe("g1");
    expect(emptyAudit.healthy).toBe(true);
    const auditKeys = [
      "orphan_actions_without_phase",
      "multi_phase_actions",
      "deadlocked_actions",
      "stale_in_progress",
      "completed_containers_still_open",
      "pending_decisions",
      "pending_supersedes",
      "open_blocking_findings",
      "open_actions_on_failing_gates",
      "accepted_decisions_without_impl",
      "done_actions_missing_evidence",
    ] as const;
    expect(Object.keys(emptyAudit.counts)).toHaveLength(auditKeys.length);
    for (const k of auditKeys) {
      expect(emptyAudit.counts[k]).toBe(0);
      expect(emptyAudit[k]).toEqual([]);
    }

    expect(await getPendingDecisions(emptyStore, "g1")).toEqual({
      graph: "g1",
      proposed_decisions: [],
      proposed_supersedes: [],
    });

    await expect(exportCanonicalSnapshot(emptyStore, "bad graph!")).rejects.toThrow();
    const emptySnap = await exportCanonicalSnapshot(emptyStore, "g1");
    expect(emptySnap).toMatchObject({
      graph: "g1",
      last_seq: 0,
      counts: { nodes: 0, edges: 0 },
      nodes: [],
      edges: [],
    });
    expect(emptyQueries).toHaveLength(0);

    await expect(getActionContext(emptyStore, "g1", "act:1")).rejects.toThrow(/not found/);
    await expect(cypherRead(emptyStore, "bad graph!", "MATCH (n) RETURN n")).rejects.toThrow();
    await expect(cypherRead(emptyStore, "g1", "CREATE (n) RETURN n")).rejects.toThrow(GuardrailError);

    // Non-critical finding (pending_decisions > 0) keeps healthy=true and passes accurate stale cutoff
    const auditQueries: Array<{ cypher: string; params?: Record<string, unknown> }> = [];
    const healthyStore = createFakeStore({
      recordedQueries: auditQueries,
      queryHandler: (cypher) =>
        cypher.includes("Decision {status: 'proposed'}") ? [{ id: "d:1", title: "D1", source_ref: "" }] : [],
    });
    const beforeAuditMs = Date.now();
    const healthyAudit = await auditGraph(healthyStore, "g1", { stale_days: 3 });
    expect(healthyAudit.healthy).toBe(true);
    expect(healthyAudit.counts.pending_decisions).toBe(1);
    const staleQuery = auditQueries.find((q) => q.cypher.includes("$cutoff"));
    expect(staleQuery?.params?.cutoff).toBeTypeOf("string");
    const cutoffMs = Date.parse(String(staleQuery?.params?.cutoff));
    expect(Math.abs(beforeAuditMs - 3 * 86_400_000 - cutoffMs)).toBeLessThan(60_000);

    // Each critical anomaly flips healthy=false independently
    for (const marker of [
      "WHERE ph_cnt = 0",
      "WHERE size(phases) > 1",
      "d.status IN ['obsolete'",
      "WHERE f.blocking = true AND f.resolved = false",
      "WHERE a.evidence IS NULL",
    ]) {
      const badStore = createFakeStore({
        queryHandler: (cypher) => (cypher.includes(marker) ? [{ id: "x" }] : []),
      });
      expect((await auditGraph(badStore, "g1")).healthy).toBe(false);
    }

    const queries: Array<{ cypher: string; params?: Record<string, unknown>; readOnly?: boolean }> = [];
    const richStore = createFakeStore({
      graphs: ["g2", "g1", "bad graph!"],
      logDirs: ["g2", "g1"],
      dbSeq: { g1: 2, g2: 1 },
      recordedQueries: queries,
      nodes: {
        "act:1": { id: "act:1", label: "Action", props: { id: "act:1", title: "A1" } },
        "phase:1": { id: "phase:1", label: "Phase", props: { id: "phase:1", name: "P1" } },
      },
      events: [makeEvent(1, "upsert_phase", { id: "p:1", name: "P1", order: 1 })],
      queryHandler: (cypher) => {
        if (cypher.includes("RETURN count(n)")) return [{ cnt: 5 }];
        if (cypher.includes("RETURN count(r)")) return [];
        if (cypher.includes("MATCH (root")) return [{ id: "act:1", labels: ["Action"], props: { id: "act:1" } }];
        if (cypher.includes("MATCH (n) WHERE NOT n:_Meta")) {
          return [
            { id: "act:1", labels: ["Action"], props: { id: "act:1", b: 2, a: 1 } },
            { id: "p:1", labels: ["Phase"], props: null },
          ];
        }
        if (cypher.includes("WHERE NOT a:_Meta AND NOT b:_Meta")) {
          return [
            { src: "act:1", type: "PART_OF", dst: "p:1", props: { z: 1, a: 2 } },
            { src: "act:1", type: "TOUCHES", dst: "art:1", props: null },
          ];
        }
        if (cypher.includes("MATCH (a)-[r")) return [{ src: "act:1", type: "TOUCHES", dst: "art:1", props: {} }];
        return [{ id: "row:1" }];
      },
    });

    expect(await listGraphs(richStore)).toEqual([
      { graph: "g1", kind: "project", log_events: 1, db_last_seq: 2, in_sync: false },
      { graph: "g2", kind: "project", log_events: 1, db_last_seq: 1, in_sync: true },
    ]);

    await expect(getActionContext(richStore, "g1", "phase:1")).rejects.toThrow(/not found/);
    queries.length = 0;
    const ctx = await getActionContext(richStore, "g1", "act:1");
    expect(ctx.action).toEqual({ id: "act:1", title: "A1" });
    expect(queries).toHaveLength(9);
    for (const q of queries) {
      expect(q.params).toEqual({ id: "act:1" });
    }

    expect((await getPendingDecisions(richStore, "g1")).proposed_decisions).toHaveLength(1);

    queries.length = 0;
    const sub = await getSubgraph(richStore, "g1", "act:1", 9, ["TOUCHES", "PART_OF", "TOUCHES_bad", "123"]);
    expect(sub.depth).toBe(4);
    expect(sub.nodes).toEqual([{ id: "act:1", label: "Action", props: { id: "act:1" } }]);
    expect(sub.edges).toEqual([{ src: "act:1", type: "TOUCHES", dst: "art:1", props: {} }]);
    expect(queries[0].cypher).toContain("[:TOUCHES|PART_OF*0..4]");
    expect(queries[0].params).toEqual({ root_id: "act:1" });
    expect(queries[1].params).toEqual({ ids: ["act:1"] });

    queries.length = 0;
    const subEmptyEdges = await getSubgraph(richStore, "g1", "act:1", 2, []);
    expect(subEmptyEdges.depth).toBe(2);
    expect(queries[0].cypher).toContain("[*0..2]");

    queries.length = 0;
    const subNoValid = await getSubgraph(richStore, "g1", "act:1", -2, ["123"]);
    expect(subNoValid.depth).toBe(1);
    expect(queries[0].cypher).toContain("[*0..1]");

    const emptyRootStore = createFakeStore({ queryHandler: () => [] });
    expect(await getSubgraph(emptyRootStore, "g1", "act:none")).toEqual({
      graph: "g1",
      root_id: "act:none",
      nodes: [],
      edges: [],
    });

    const fullSnap = await exportCanonicalSnapshot(richStore, "g1");
    expect(fullSnap.last_seq).toBe(2);
    expect(fullSnap.counts).toEqual({ nodes: 2, edges: 2 });
    expect(fullSnap.nodes).toEqual([
      { id: "act:1", label: "Action", props: { a: 1, b: 2, id: "act:1" } },
      { id: "p:1", label: "Phase", props: {} },
    ]);
    expect(fullSnap.edges).toEqual([
      { src: "act:1", type: "PART_OF", dst: "p:1", props: { a: 2, z: 1 } },
      { src: "act:1", type: "TOUCHES", dst: "art:1", props: {} },
    ]);

    const mvpView = await exportView(richStore, "g1", "mvp_roadmap");
    expect(mvpView).toMatchObject({ graph: "g1", view: "mvp_roadmap", constraints: [{ id: "row:1" }] });
    expect((await exportView(richStore, "g1", "critical_path")).dependency_edges).toBeDefined();
    expect((await exportView(richStore, "g1", "decisions")).decisions).toBeDefined();
    expect((await exportView(richStore, "g1", "tech_debt")).gates).toBeDefined();
    const histView = await exportView(richStore, "g1", "history");
    expect((histView.change_log as { total_matched: number }).total_matched).toBe(1);
    const fullView = await exportView(richStore, "g1", "full");
    expect(fullView.counts).toEqual({ nodes: 5, edges: 0 });
    expect(fullView.last_seq).toBe(2);

    const ro = await cypherRead(richStore, "g1", "MATCH (n) RETURN count(n) AS cnt");
    expect(ro.row_count).toBe(1);
    expect(ro.rows[0].cnt).toBe(5);
  });

  it("traces all node history roles, decision history links, and changelog boundary filters", async () => {
    const events: GraphEvent[] = [
      makeEvent(1, "upsert_phase", { id: "p:1", name: "P1", order: 1 }, { actor: "cli:seed-demo", ts: "2026-01-01T00:00:01.000Z" }),
      makeEvent(2, "upsert_action", { id: "a:1", title: "A1", kind: "slice", phase_id: "p:1", parent_id: "a:ws" }, { actor: "agent:alice", ts: "2026-01-01T00:00:02.000Z" }),
      makeEvent(3, "reparent_action", { action_id: "a:1", new_parent_id: "p:2", remove_old_phase_links: true, remove_old_action_parents: false }, { actor: "agent:bob", ts: "2026-01-01T00:00:03.000Z" }),
      makeEvent(4, "link_nodes", { src: "a:2", dst: "a:1", relation: "DEPENDS_ON", reason: "r", note: "n", intent: "test" }, { actor: "agent:bob", ts: "2026-01-01T00:00:04.000Z" }),
      makeEvent(5, "record_finding", { id: "f:1", title: "F1", kind: "risk", summary: "s", blocking: true, target_id: "a:1" }, { actor: "agent:bob", ts: "2026-01-01T00:00:05.000Z" }),
      makeEvent(6, "resolve_finding", { id: "f:1", resolution: "fixed" }, { actor: "agent:bob", ts: "2026-01-01T00:00:06.000Z" }),
      makeEvent(7, "supersede_action", { new_action_id: "a:2", old_action_id: "a:1" }, { actor: "agent:alice", ts: "2026-01-01T00:00:07.000Z" }),
      makeEvent(8, "propose_decision", { id: "d:1", title: "D1", rationale: "r1" }, { actor: "agent:alice", ts: "2026-01-01T00:00:08.000Z" }),
      makeEvent(9, "propose_decision", { id: "d:1", title: "D1", rationale: "r1" }, { actor: "agent:alice", ts: "2026-01-01T00:00:09.000Z" }),
      makeEvent(10, "propose_decision_supersede", { new_decision_id: "d:2", old_decision_id: "d:1" }, { actor: "agent:alice", ts: "2026-01-01T00:00:10.000Z" }),
      makeEvent(11, "approve_decision", { id: "d:2", decision: "accepted", note: "ok" }, { actor: "human:cli", ts: "2026-01-01T00:00:11.000Z" }),
      makeEvent(12, "link_nodes", { src: "a:2", dst: "d:2", relation: "IMPLEMENTS" }, { actor: "agent:alice", ts: "2026-01-01T00:00:12.000Z" }),
      makeEvent(13, "upsert_phase", { title: "" }, { actor: "agent:alice", ts: "2026-01-01T00:00:13.000Z" }),
    ];

    const store = createFakeStore({
      events,
      nodes: {
        "a:1": { id: "a:1", label: "Action", props: { status: "obsolete" } },
        "d:1": { id: "d:1", label: "Decision", props: { status: "superseded" } },
      },
      queryHandler: (cypher) => {
        if (cypher.includes("MATCH (d:Decision)")) {
          return [
            { id: "d:1", title: null, status: null, source_ref: null, valid_from: "t1", valid_to: "t2", approved_by: null, approved_at: null, approval_note: null },
            { id: "d:2", title: "D2", status: "accepted", source_ref: "gh:#2", valid_from: "t2", valid_to: null, approved_by: "human", approved_at: "t2", approval_note: "ok" },
          ];
        }
        if (cypher.includes("MATCH (n:Decision)-[r:SUPERSEDES]->(o:Decision)")) {
          return [{ new_id: "d:2", new_title: null, old_id: "d:1", old_title: null, approval_state: "accepted", rationale: "r" }];
        }
        if (cypher.includes("IMPLEMENTS|GOVERNED_BY")) return [{ dec_id: "d:2", refs: ["a:2", ""] }];
        if (cypher.includes("MATCH (newer)-[r:SUPERSEDES*1..10]->")) return [{ id: "d:2", title: "D2", status: "accepted" }];
        return [];
      },
    });

    // Node history across all roles
    const a1 = await getNodeHistory(store, "g1", "a:1", { include_edges: true });
    expect(a1.timeline.map((t) => t.role)).toEqual(["subject", "subject", "edge_dst", "finding_target", "superseded_by"]);
    expect(a1.timeline[1].detail).toEqual({ new_parent_id: "p:2", remove_old_phase_links: true, remove_old_action_parents: false });
    expect(a1.timeline[2].detail).toEqual({ src: "a:2", relation: "DEPENDS_ON", dst: "a:1", reason: "r", note: "n", intent: "test" });
    expect(a1.timeline[3].detail).toEqual({ finding_id: "f:1", title: "F1", kind: "risk", blocking: true });
    expect(a1.timeline[4].changes).toEqual([{ field: "status", before: null, after: "obsolete" }]);
    expect((await getNodeHistory(store, "g1", "a:1", { include_edges: false })).timeline.every((t) => t.role !== "edge_dst")).toBe(true);
    expect((await getNodeHistory(store, "g1", "a:1", { limit: 2 })).timeline).toHaveLength(2);
    expect((await getNodeHistory(store, "g1", "a:2")).timeline.map((t) => t.role)).toEqual(["edge_src", "supersedes", "edge_src"]);
    expect((await getNodeHistory(store, "g1", "p:1")).timeline[1]).toMatchObject({ role: "edge_dst", detail: { child_action_id: "a:1", title: "A1", relation: "PART_OF" } });
    expect((await getNodeHistory(store, "g1", "p:2")).timeline[0]).toMatchObject({ role: "edge_dst", detail: { child_action_id: "a:1", relation: "PART_OF" } });
    expect((await getNodeHistory(store, "g1", "a:ws")).timeline[0]).toMatchObject({ role: "edge_dst" });
    expect((await getNodeHistory(store, "g1", "f:1")).timeline[1].changes).toContainEqual({ field: "resolution", before: null, after: "fixed" });
    const d1 = await getNodeHistory(store, "g1", "d:1");
    expect(d1.timeline[1].changes).toBeUndefined();
    expect(d1.timeline[2].detail).toEqual({ proposed_superseded_by: "d:2" });
    expect(d1.timeline[3]).toMatchObject({ op: "decision_superseded", detail: { superseded_by: "d:2" } });
    expect((await getNodeHistory(store, "g1", "d:2")).timeline[1].changes).toContainEqual({ field: "approval_note", before: null, after: "ok" });

    // Decision history including empty graph
    expect((await getDecisionHistory(createFakeStore({ graphs: [] }), "g1")).decisions).toEqual([]);
    const dh = await getDecisionHistory(store, "g1");
    expect(dh.summary).toMatchObject({ total: 2, accepted: 1, proposed: 1 });
    expect(dh.decisions[0]).toMatchObject({ id: "d:1", title: "d:1", superseded_by: [{ id: "d:2", title: "d:2" }] });
    expect(dh.decisions[1].events.map((e) => e.seq)).toEqual([10, 11]);

    // Changelog boundary checks
    const exactWindow = await getChangeLog(store, "g1", {
      since: "2026-01-01T00:00:04.000Z",
      until: "2026-01-01T00:00:06.000Z",
      since_seq: 4,
      actor: "BOB",
    });
    expect(exactWindow.entries.map((e) => e.seq)).toEqual([5, 6]);
    expect((await getChangeLog(store, "g1", { scope: "decisions", exclude_seed: true })).entries.map((e) => e.seq)).toEqual([8, 9, 10, 11, 12]);
    expect((await getChangeLog(store, "g1", { scope: "plan", exclude_seed: true })).entries.map((e) => e.seq)).toEqual([2, 3, 4, 7, 13]);
    expect((await getChangeLog(store, "g1", { scope: "implementation" })).entries.map((e) => e.seq)).toEqual([5, 6, 12]);
    const allEntries = (await getChangeLog(store, "g1", { scope: "all" })).entries;
    expect(allEntries[allEntries.length - 1]).toMatchObject({ target: "unknown", summary: {} });
  });
});
