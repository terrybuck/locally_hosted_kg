import { describe, expect, it } from "vitest";
import {
  buildNeutralOptionMap,
  JevRetrieverService,
  resolveSelectedIds,
  type FetchLike,
  type RetrieverConfig,
} from "./selector.js";

function mcpOk(payload: unknown): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

const sampleIndex = {
  graph: "demo",
  last_seq: 12,
  count: 2,
  items: [
    { id: "act:auth", label: "Action", title: "Auth middleware", status: "open", summary: "Add JWT checks" },
    { id: "dec:local", label: "Decision", title: "Localhost only", status: "accepted", summary: "Bind 127.0.0.1" },
  ],
};

describe("jev-retriever sidecar selector", () => {
  it("maps neutral option IDs back to canonical node IDs and enforces maxNodes", () => {
    const { optionToId, lines } = buildNeutralOptionMap(sampleIndex.items);
    expect(lines[0]).toMatch(/^opt_0 \[Action,open\] Auth middleware/);
    expect(resolveSelectedIds(["opt_1", "opt_0", "opt_99", "opt_1"], optionToId, 2)).toEqual([
      "dec:local",
      "act:auth",
    ]);
    expect(resolveSelectedIds(["opt_1", "opt_0"], optionToId, 1)).toEqual(["dec:local"]);
  });

  it("selects neutral IDs via fast-tier backend and hydrates canonical payloads via kg-mcp", async () => {
    const calls: string[] = [];
    const fetchFn: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/mcp")) {
        const body = JSON.parse(String(init?.body)) as { params: { name: string } };
        if (body.params.name === "get_node_index") return mcpOk(sampleIndex);
        if (body.params.name === "hydrate_nodes") {
          return mcpOk({ graph: "demo", nodes: [{ id: "act:auth" }, { id: "dec:local" }], edges: [] });
        }
      }
      return new Response(JSON.stringify({ selected: ["opt_0"], confidence: "high" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const config: RetrieverConfig = {
      kgUrl: "http://127.0.0.1:8787",
      defaultGraph: "demo",
      backend: "typesafe-jev",
      backendUrl: "http://127.0.0.1:9999/decide",
      timeoutMs: 2000,
    };
    const svc = new JevRetrieverService(config, fetchFn);
    const res = await svc.retrieve({ query: "auth checks", max_nodes: 5 });
    expect(res.mode).toBe("jev_sidecar");
    expect(res.confidence).toBe("high");
    expect(res.node_ids).toEqual(["act:auth"]);
    expect(calls).toContain("http://127.0.0.1:9999/decide");
  });

  it("falls back deterministically to search_nodes + get_frontier when backend is unconfigured or ambiguous", async () => {
    const fetchFn: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/mcp")) {
        const body = JSON.parse(String(init?.body)) as { params: { name: string } };
        if (body.params.name === "get_node_index") return mcpOk(sampleIndex);
        if (body.params.name === "search_nodes") return mcpOk({ nodes: [{ id: "act:auth" }] });
        if (body.params.name === "get_frontier") return mcpOk({ ready: [{ id: "act:auth" }] });
        if (body.params.name === "hydrate_nodes") return mcpOk({ nodes: [{ id: "act:auth" }], edges: [] });
      }
      return new Response(JSON.stringify({ selected: [], confidence: "ambiguous" }), { status: 200 });
    };

    const unconfigured = new JevRetrieverService(
      { kgUrl: "http://127.0.0.1:8787", defaultGraph: "demo", backend: "none", timeoutMs: 2000 },
      fetchFn,
    );
    const res1 = await unconfigured.retrieve({ query: "auth" });
    expect(res1.mode).toBe("deterministic_fallback");
    expect(res1.node_ids).toEqual(["act:auth"]);

    const ambiguous = new JevRetrieverService(
      {
        kgUrl: "http://127.0.0.1:8787",
        defaultGraph: "demo",
        backend: "typesafe-jev",
        backendUrl: "http://127.0.0.1:9999/decide",
        timeoutMs: 2000,
      },
      fetchFn,
    );
    const res2 = await ambiguous.retrieve({ query: "something unclear" });
    expect(res2.mode).toBe("deterministic_fallback");
    expect(res2.reason).toMatch(/ambiguous/);
  });
});
