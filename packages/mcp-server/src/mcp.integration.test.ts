import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { GraphStore } from "@repo-graphs/core";
import { createKgMcpServer } from "./tools.js";

const FALKORDB_URL = process.env.FALKORDB_URL ?? "redis://127.0.0.1:6379";

async function mcpPost(url: string, body: Record<string, unknown>) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    return { status: res.status, json: JSON.parse(dataLines[dataLines.length - 1]) };
  }
  return { status: res.status, json: JSON.parse(text) };
}

function createTestMcpHttpServer(
  store: GraphStore,
  defaultGraph: string,
  enableApproval: () => boolean,
): http.Server {
  return http.createServer(async (req, res) => {
    if (req.url === "/mcp" && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const mcp = createKgMcpServer(store, {
        defaultGraph,
        enableDecisionApprovalTool: enableApproval(),
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        transport.close().catch(() => {});
        mcp.close().catch(() => {});
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      return;
    }
    res.writeHead(404).end();
  });
}

describe("MCP Streamable HTTP integration tests", () => {
  let tmpDir: string;
  let store: GraphStore;
  let server: http.Server;
  let mcpUrl: string;
  let allowApproveTool = false;
  let nextId = 1;
  const graph = `test_mcp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const res = await mcpPost(mcpUrl, {
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const result = res.json.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    return { isError: Boolean(result.isError), data: JSON.parse(result.content[0].text) };
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-graphs-mcp-"));
    store = await GraphStore.connect({ falkorUrl: FALKORDB_URL, graphsDir: tmpDir });
    await store.commitOp(graph, "test", "seed phase", "upsert_phase", {
      id: "phase:mvp",
      name: "MVP",
      order: 1,
      status: "active",
      exit_criteria: [],
    });

    server = createTestMcpHttpServer(store, graph, () => allowApproveTool);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    mcpUrl = `http://127.0.0.1:${port}/mcp`;
  });

  afterAll(async () => {
    server.close();
    try {
      const existing = await store.db.list();
      if (existing.includes(graph)) {
        await store.selectGraph(graph).delete();
      }
    } finally {
      await store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("gates approve_decision behind enableDecisionApprovalTool and round-trips every read and write tool", async () => {
    // 1. Default server hides approve_decision and every tool has a non-empty description
    allowApproveTool = false;
    const listRes = await mcpPost(mcpUrl, { jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} });
    expect(listRes.status).toBe(200);
    const toolsList = listRes.json.result.tools as Array<{ name: string; description?: string }>;
    for (const tool of toolsList) {
      expect(tool.description?.trim().length).toBeGreaterThan(0);
    }
    const toolNames = toolsList.map((t) => t.name);
    expect(toolNames).toContain("get_frontier");
    expect(toolNames).toContain("get_node_history");
    expect(toolNames).toContain("get_decision_history");
    expect(toolNames).toContain("get_change_log");
    expect(toolNames).not.toContain("approve_decision");

    const base = { graph, actor: "copilot:test", rationale: "MCP round-trip" };

    // 2. Write tools: upsert_action, update_action, update_action_status, link_nodes, supersede_action
    const a1 = await callTool("upsert_action", {
      ...base,
      id: "act:s1",
      title: "Slice S1",
      kind: "slice",
      priority: "p0",
      phase_id: "phase:mvp",
    });
    expect(a1.isError).toBe(false);
    expect(a1.data.id).toBe("act:s1");

    const a2 = await callTool("upsert_action", {
      ...base,
      id: "act:s2",
      title: "Slice S2",
      kind: "slice",
      priority: "p1",
      phase_id: "phase:mvp",
    });
    expect(a2.isError).toBe(false);

    const upd = await callTool("update_action", { ...base, id: "act:s1", priority: "p1" });
    expect(upd.isError).toBe(false);
    expect(upd.data.op).toBe("update_action");

    const link = await callTool("link_nodes", {
      ...base,
      src: "act:s2",
      dst: "act:s1",
      relation: "DEPENDS_ON",
      reason: "seq",
    });
    expect(link.isError).toBe(false);
    expect(link.data.relation).toBe("DEPENDS_ON");

    // Structured GuardrailError on closing without evidence
    const badClose = await callTool("update_action_status", { ...base, id: "act:s1", status: "done" });
    expect(badClose.isError).toBe(true);
    expect(badClose.data.error).toBe("EVIDENCE_REQUIRED");

    // Structured INTERNAL_ERROR on missing action context
    const missingCtx = await callTool("get_action_context", { graph, action_id: "act:missing" });
    expect(missingCtx.isError).toBe(true);
    expect(missingCtx.data.error).toBe("INTERNAL_ERROR");

    const goodClose = await callTool("update_action_status", {
      ...base,
      id: "act:s1",
      status: "done",
      evidence: "vitest green",
    });
    expect(goodClose.isError).toBe(false);
    expect(goodClose.data.status).toBe("done");

    const a3 = await callTool("upsert_action", {
      ...base,
      id: "act:s3",
      title: "Slice S3 replaces S2",
      kind: "slice",
      phase_id: "phase:mvp",
    });
    expect(a3.isError).toBe(false);
    const supAct = await callTool("supersede_action", {
      ...base,
      new_action_id: "act:s3",
      old_action_id: "act:s2",
    });
    expect(supAct.isError).toBe(false);
    expect(supAct.data.old_action_id).toBe("act:s2");

    // 3. Governance, artifacts, findings, snapshot
    const d1 = await callTool("propose_decision", {
      ...base,
      id: "dec:1",
      title: "ADR 1",
      decision_rationale: "Initial choice",
    });
    expect(d1.isError).toBe(false);
    expect(d1.data.status).toBe("proposed");

    const d2 = await callTool("propose_decision", {
      ...base,
      id: "dec:2",
      title: "ADR 2",
      decision_rationale: "Better choice",
    });
    expect(d2.isError).toBe(false);

    const supDec = await callTool("propose_decision_supersede", {
      ...base,
      new_decision_id: "dec:2",
      old_decision_id: "dec:1",
    });
    expect(supDec.isError).toBe(false);
    expect(supDec.data.approval_state).toBe("proposed");

    allowApproveTool = true;
    const approve = await callTool("approve_decision", {
      ...base,
      id: "dec:2",
      decision: "accepted",
      note: "Human approved",
    });
    expect(approve.isError).toBe(false);
    expect(approve.data.decision).toBe("accepted");

    const art = await callTool("upsert_artifact", {
      ...base,
      id: "art:1",
      path: "src/app.ts",
      kind: "file",
    });
    expect(art.isError).toBe(false);

    const gate = await callTool("update_artifact_gate", {
      ...base,
      id: "art:1",
      gate_status: "pass",
      summary: "all green",
    });
    expect(gate.isError).toBe(false);
    expect(gate.data.gate_status).toBe("pass");

    const finding = await callTool("record_finding", {
      ...base,
      id: "find:1",
      title: "Perf note",
      kind: "benchmark",
      summary: "fast",
      target_id: "act:s3",
    });
    expect(finding.isError).toBe(false);

    const resolved = await callTool("resolve_finding", {
      ...base,
      id: "find:1",
      resolution: "verified",
    });
    expect(resolved.isError).toBe(false);
    expect(resolved.data.status).toBe("resolved");

    const snap = await callTool("write_snapshot", { graph });
    expect(snap.isError).toBe(false);
    expect(fs.existsSync(snap.data.path as string)).toBe(true);

    // 4. Every read tool
    expect((await callTool("list_graphs")).data.graphs.some((g: { graph: string }) => g.graph === graph)).toBe(true);
    expect((await callTool("search_nodes", { graph, query: "Slice S3" })).data.count).toBe(1);
    expect((await callTool("get_frontier", { graph, phase: "phase:mvp" })).data.ready.map((a: { id: string }) => a.id)).toEqual([
      "act:s3",
    ]);
    expect((await callTool("get_action_context", { graph, action_id: "act:s3" })).data.action.id).toBe("act:s3");
    expect((await callTool("get_plan_tree", { graph, include_done: true })).data.phases.length).toBe(1);
    expect((await callTool("get_pending_decisions", { graph })).data.proposed_decisions).toEqual([]);
    expect((await callTool("get_subgraph", { graph, root_id: "act:s3", depth: 1 })).data.nodes.length).toBeGreaterThan(0);
    expect((await callTool("audit_graph", { graph })).data.graph).toBe(graph);
    expect((await callTool("export_view", { graph, view: "history" })).data.view).toBe("history");
    expect((await callTool("get_node_history", { graph, node_id: "act:s1" })).data.event_count).toBeGreaterThan(1);
    expect((await callTool("get_decision_history", { graph })).data.summary.total).toBe(2);
    expect((await callTool("get_change_log", { graph, scope: "all" })).data.total_matched).toBeGreaterThan(5);
    expect(
      (await callTool("cypher_read", { graph, query: "MATCH (n:Action) RETURN count(n) AS cnt" })).data.rows[0].cnt,
    ).toBe(3);
  });
});
