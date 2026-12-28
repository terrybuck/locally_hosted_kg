import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { GuardrailError, type GraphEvent, type GraphStore } from "@repo-graphs/core";
import { commitAndSummarize, fail, ok, stripUndefined, wrapTool } from "./tool-helpers.js";
import { createKgMcpServer } from "./tools.js";

function createFakeMcpStore() {
  const committed: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const queries: Array<{ cypher: string; params?: Record<string, unknown> }> = [];
  let snapshotWritten = "";
  const events: GraphEvent[] = [
    {
      seq: 1,
      ts: "2026-01-01T00:00:01.000Z",
      graph: "demo_app",
      actor: "cli:seed-demo",
      op: "upsert_action",
      rationale: "seed",
      payload: { id: "act:1", title: "A1", kind: "slice" },
    },
    {
      seq: 2,
      ts: "2026-01-01T00:00:02.000Z",
      graph: "demo_app",
      actor: "agent:unit",
      op: "link_nodes",
      rationale: "dep",
      payload: { src: "act:2", dst: "act:1", relation: "DEPENDS_ON" },
    },
  ];
  const store = {
    db: { list: async () => ["demo_app"] },
    eventLog: {
      listGraphDirs: () => ["demo_app"],
      getLastSeq: () => events.length,
      readEvents: () => events,
      writeSnapshot: (graph: string) => {
        snapshotWritten = `/tmp/${graph}/snapshot.json`;
        return snapshotWritten;
      },
    },
    getDbLastSeq: async () => events.length,
    getNodeInfo: async (_g: string, id: string) =>
      id === "act:1" ? { id: "act:1", label: "Action", props: { id: "act:1", title: "A1" } } : null,
    queryRows: async (_g: string, cypher: string, params?: Record<string, unknown>) => {
      queries.push({ cypher, params });
      if (cypher.includes("open_children_count")) {
        return [
          { id: "act:1", title: "A1", kind: "slice", priority: "p1", status: "open", origin: "", phases: ["phase:mvp"], parent_actions: [], open_children_count: 0, superseded_by_count: 0 },
          { id: "act:2", title: "A2", kind: "bug", priority: "p1", status: "open", origin: "", phases: ["phase:p2"], parent_actions: [], open_children_count: 0, superseded_by_count: 0 },
        ];
      }
      if (cypher.includes("MATCH (p:Phase)")) {
        return [{ id: "phase:mvp", name: "MVP", order: 1, status: "active", exit_criteria: [] }];
      }
      if (cypher.includes("direct_parents")) {
        return [
          { id: "act:1", title: "Open", kind: "slice", status: "open", priority: "p1", direct_parents: ["phase:mvp"] },
          { id: "act:done", title: "Done", kind: "slice", status: "done", priority: "p1", direct_parents: ["phase:mvp"] },
        ];
      }
      if (cypher.includes("coalesce(n.description")) {
        return [{ id: "act:1", labels: ["Action"], title: "A1", status: "open", kind: "slice", origin: "", body: "x" }];
      }
      return [];
    },
    commitOp: async (
      graph: string,
      actor: string,
      rationale: string,
      op: GraphEvent["op"],
      payload: Record<string, unknown>,
    ): Promise<GraphEvent> => {
      committed.push({ op, payload });
      return { seq: committed.length, ts: "2026-01-01T00:00:00.000Z", graph, actor, op, rationale, payload };
    },
  } as unknown as GraphStore;
  return { store, committed, queries, getSnapshotWritten: () => snapshotWritten };
}

describe("MCP tool-helpers and server registration unit tests", () => {
  it("formats ok and fail responses for GuardrailError, Error, and non-Error values", async () => {
    const okRes = ok({ a: 1 });
    expect(okRes.content[0].type).toBe("text");
    expect(JSON.parse(okRes.content[0].text)).toEqual({ a: 1 });

    const gFail = fail(new GuardrailError("BAD_CODE", "guard msg"));
    expect(gFail.isError).toBe(true);
    expect(JSON.parse(gFail.content[0].text)).toEqual({ error: "BAD_CODE", message: "guard msg" });

    const eFail = fail(new Error("boom"));
    expect(JSON.parse(eFail.content[0].text)).toEqual({ error: "INTERNAL_ERROR", message: "boom" });

    const sFail = fail("raw string failure");
    expect(JSON.parse(sFail.content[0].text)).toEqual({
      error: "INTERNAL_ERROR",
      message: "raw string failure",
    });

    const wrappedOk = wrapTool(async (n: number) => ({ doubled: n * 2 }));
    expect(JSON.parse((await wrappedOk(4)).content[0].text)).toEqual({ doubled: 8 });

    const wrappedErr = wrapTool(async () => {
      throw new GuardrailError("E_CODE", "nope");
    });
    const errRes = await wrappedErr(undefined);
    expect("isError" in errRes && errRes.isError).toBe(true);
    expect(JSON.parse(errRes.content[0].text).error).toBe("E_CODE");
  });

  it("strips undefined keys and commits cleanly via commitAndSummarize", async () => {
    const stripped = stripUndefined({ a: 1, b: undefined, c: "", d: false });
    expect(stripped).toEqual({ a: 1, c: "", d: false });
    expect(Object.keys(stripped)).toEqual(["a", "c", "d"]);
    expect("b" in stripped).toBe(false);

    const { store, committed } = createFakeMcpStore();
    const summary = await commitAndSummarize(
      store,
      "update_action",
      { graph: "demo_app", actor: "a", rationale: "r", id: "act:1", priority: "p0", title: undefined },
      (_ev, payload) => ({ id: payload.id }),
    );
    expect(committed[0].payload).toEqual({ id: "act:1", priority: "p0" });
    expect("title" in committed[0].payload).toBe(false);
    expect(summary).toEqual({
      seq: 1,
      ts: "2026-01-01T00:00:00.000Z",
      op: "update_action",
      id: "act:1",
    });
  });

  it("registers and executes all read and write tools with strict schema and forwarding checks", async () => {
    const { store, committed, queries, getSnapshotWritten } = createFakeMcpStore();
    const server = createKgMcpServer(store, { defaultGraph: "demo_app", enableDecisionApprovalTool: true });
    const client = new Client({ name: "unit-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      expect(client.getServerVersion()).toEqual({ name: "repo-graphs-mcp", version: "0.2.0" });

      const { tools } = await client.listTools();
      expect(tools.length).toBe(31);
      const byName = new Map(tools.map((t) => [t.name, t]));
      for (const t of tools) {
        expect(t.description?.trim().length).toBeGreaterThan(0);
      }

      const propDesc = (toolName: string, prop: string): string => {
        const props = (byName.get(toolName)?.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
        return props[prop]?.description ?? "";
      };
      expect(propDesc("search_nodes", "graph")).toContain("demo_app");
      expect(propDesc("search_nodes", "query").length).toBeGreaterThan(0);
      expect(propDesc("get_frontier", "phase").length).toBeGreaterThan(0);
      expect(propDesc("get_frontier", "kind").length).toBeGreaterThan(0);
      expect(propDesc("get_change_log", "since").length).toBeGreaterThan(0);
      expect(propDesc("get_change_log", "until").length).toBeGreaterThan(0);

      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await client.callTool({ name, arguments: args });
        const content = res.content as Array<{ text: string }>;
        return { isError: Boolean(res.isError), data: JSON.parse(content[0].text) };
      };

      // Read tools & option forwarding / defaults
      expect((await call("list_graphs")).data.graphs).toHaveLength(1);

      queries.length = 0;
      const searchRes = await call("search_nodes", { query: "x", label: "Action", status: "open", limit: 10 });
      expect(searchRes.data.nodes).toHaveLength(1);
      expect(queries[0].cypher).toContain("MATCH (n:Action)");

      const frontierRes = await call("get_frontier", { phase: "phase:mvp", kind: "slice", limit: 5 });
      expect(frontierRes.data.graph).toBe("demo_app");
      expect(frontierRes.data.ready.map((a: { id: string }) => a.id)).toEqual(["act:1"]);
      expect((await call("get_roadmap", { phase: "phase:mvp", kind: "slice" })).data.graph).toBe("demo_app");
      expect((await call("get_action_context", { action_id: "act:1" })).data.action.id).toBe("act:1");

      const defaultTree = await call("get_plan_tree");
      expect(defaultTree.data.phases[0].actions.map((a: { id: string }) => a.id)).toEqual(["act:1"]);
      const fullTree = await call("get_plan_tree", { phase: "phase:mvp", include_done: true });
      expect(fullTree.data.phases[0].actions.map((a: { id: string }) => a.id)).toEqual(["act:1", "act:done"]);
      expect((await call("get_plan_tree", { phase: "phase:other" })).data.phases).toHaveLength(0);

      expect((await call("get_pending_decisions")).data.graph).toBe("demo_app");
      expect((await call("get_subgraph", { root_id: "act:1", depth: 2 })).data.root_id).toBe("act:1");

      queries.length = 0;
      const beforeAudit = Date.now();
      expect((await call("audit_graph", { stale_days: 3 })).data.healthy).toBe(true);
      const staleQ = queries.find((q) => q.cypher.includes("$cutoff"));
      expect(Math.abs(beforeAudit - 3 * 86_400_000 - Date.parse(String(staleQ?.params?.cutoff)))).toBeLessThan(60_000);

      expect((await call("export_view")).data.view).toBe("mvp_roadmap");
      expect((await call("export_view", { view: "decisions" })).data.view).toBe("decisions");

      const histDefault = await call("get_node_history", { node_id: "act:1" });
      expect(histDefault.data.timeline.map((e: { role: string }) => e.role)).toEqual(["subject", "edge_dst"]);
      const histNoEdges = await call("get_node_history", { node_id: "act:1", include_edges: false, limit: 5 });
      expect(histNoEdges.data.timeline.map((e: { role: string }) => e.role)).toEqual(["subject"]);

      expect((await call("get_decision_history")).data.graph).toBe("demo_app");

      const logDefault = await call("get_change_log");
      expect(logDefault.data.scope).toBe("all");
      expect(logDefault.data.total_matched).toBe(2);
      expect((await call("get_change_log", { scope: "decisions", actor: "bob" })).data.scope).toBe("decisions");
      expect((await call("get_change_log", { scope: "plan", exclude_seed: true })).data.total_matched).toBe(1);
      expect((await call("get_change_log", { scope: "implementation" })).data.scope).toBe("implementation");

      expect((await call("get_node_index")).data.graph).toBe("demo_app");
      expect(
        (
          await call("hydrate_nodes", {
            node_ids: ["act:1"],
            include_pinned: false,
            include_safety_edges: false,
          })
        ).data.graph,
      ).toBe("demo_app");

      queries.length = 0;
      expect((await call("cypher_read", { query: "MATCH (n) RETURN n", params: { k: "v" } })).data.row_count).toBe(0);
      expect(queries[0].params).toEqual({ k: "v" });

      // Write tools: verify trimming, defaults, schema validation, and exact committed ops
      const base = { actor: "agent:unit", rationale: "test" };
      expect(
        (
          await call("upsert_action", {
            ...base,
            id: "act:1",
            title: " A1 ",
            kind: "slice",
            description: "desc",
            acceptance_criteria: [" ac1 "],
            origin: " gh:#1 ",
            evidence: " ev ",
          })
        ).data.id,
      ).toBe("act:1");
      expect(committed[0].payload).toMatchObject({
        title: "A1",
        description: "desc",
        acceptance_criteria: ["ac1"],
        origin: "gh:#1",
        evidence: "ev",
      });

      expect((await call("update_action", { ...base, id: "act:1", priority: "p0" })).data.id).toBe("act:1");
      expect((await call("update_action_status", { ...base, id: "act:1", status: "in_progress" })).data.status).toBe(
        "in_progress",
      );
      expect((await call("link_nodes", { ...base, src: "act:1", dst: "act:2", relation: "DEPENDS_ON" })).data.relation).toBe(
        "DEPENDS_ON",
      );
      expect((await call("supersede_action", { ...base, new_action_id: "act:2", old_action_id: "act:1" })).data.old_action_id).toBe(
        "act:1",
      );

      expect(
        (
          await call("propose_decision", {
            ...base,
            id: "dec:1",
            title: " D1 ",
            decision_rationale: " why ",
            source_ref: " ref ",
          })
        ).data.status,
      ).toBe("proposed");
      expect(committed[5].payload).toEqual({
        id: "dec:1",
        title: "D1",
        rationale: "why",
        alternatives: [],
        source_ref: "ref",
      });

      expect(
        (
          await call("propose_decision", {
            ...base,
            id: "dec:2",
            title: "D2",
            decision_rationale: "why2",
            alternatives: [" alt1 "],
          })
        ).data.id,
      ).toBe("dec:2");
      expect(committed[6].payload.alternatives).toEqual(["alt1"]);

      expect(
        (await call("propose_decision_supersede", { ...base, new_decision_id: "dec:2", old_decision_id: "dec:1" })).data
          .approval_state,
      ).toBe("proposed");
      expect((await call("record_finding", { ...base, id: "f:1", title: "F", kind: "risk", summary: "s", target_id: "act:1" })).data.target_id).toBe(
        "act:1",
      );
      expect((await call("resolve_finding", { ...base, id: "f:1", resolution: "ok" })).data.status).toBe("resolved");
      expect((await call("upsert_artifact", { ...base, id: "art:1", path: " a.ts ", kind: "file", summary: "ok" })).data.id).toBe("art:1");
      expect(committed[10].payload).toMatchObject({ path: "a.ts", summary: "ok" });
      expect((await call("update_artifact_gate", { ...base, id: "art:1", gate_status: "pass" })).data.gate_status).toBe(
        "pass",
      );
      expect((await call("approve_decision", { ...base, id: "dec:1", decision: "accepted" })).data.decision).toBe(
        "accepted",
      );
      expect((await call("set_graph_meta", { ...base, kind: "informational" })).data.kind).toBe("informational");

      expect(committed.map((c) => c.op)).toEqual([
        "upsert_action",
        "update_action",
        "update_action_status",
        "link_nodes",
        "supersede_action",
        "propose_decision",
        "propose_decision",
        "propose_decision_supersede",
        "record_finding",
        "resolve_finding",
        "upsert_artifact",
        "update_artifact_gate",
        "approve_decision",
        "set_graph_meta",
      ]);

      expect(
        (await call("place_on_roadmap", { ...base, id: "act:1", order: 150, deadline: "2026-08-01" })).data,
      ).toMatchObject({ id: "act:1", roadmap_order: 150, deadline: "2026-08-01" });
      expect((await call("place_on_roadmap", { ...base, id: "act:1", unplace: true })).data).toMatchObject({
        id: "act:1",
        roadmap_order: null,
      });

      // Reject missing required args on validated write schemas
      expect((await client.callTool({ name: "propose_decision", arguments: {} })).isError).toBe(true);
      expect((await client.callTool({ name: "propose_decision_supersede", arguments: {} })).isError).toBe(true);
      expect((await client.callTool({ name: "resolve_finding", arguments: {} })).isError).toBe(true);

      const snapRes = await call("write_snapshot");
      expect(snapRes.data).toEqual({
        graph: "demo_app",
        path: getSnapshotWritten(),
        last_seq: 2,
        counts: { nodes: 0, edges: 0 },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("omits approve_decision when enableDecisionApprovalTool is false", async () => {
    const { store } = createFakeMcpStore();
    const server = createKgMcpServer(store, { defaultGraph: "demo_app", enableDecisionApprovalTool: false });
    const client = new Client({ name: "unit-client-no-approve", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBe(30);
      expect(tools.some((t) => t.name === "approve_decision")).toBe(false);
      expect(tools.some((t) => t.name === "set_graph_meta")).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
