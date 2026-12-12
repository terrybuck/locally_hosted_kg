import { describe, expect, it, vi } from "vitest";
import * as queriesAudit from "./queries-audit.js";
import { getNodeIndex, hydrateNodes } from "./queries-retriever.js";
import type { GraphStore } from "./store.js";

const mockSnapshot = {
  graph: "demo",
  last_seq: 42,
  generated_at: "2026-12-12T00:00:00.000Z",
  counts: { nodes: 5, edges: 3 },
  nodes: [
    {
      id: "act:1",
      label: "Action",
      props: {
        id: "act:1",
        title: "Build retriever",
        status: "open",
        kind: "slice",
        priority: "p1",
        description: "A".repeat(140),
      },
    },
    {
      id: "act:0",
      label: "Action",
      props: { id: "act:0", title: "Prereq", status: "done", kind: "slice", priority: "p1" },
    },
    {
      id: "con:local",
      label: "Constraint",
      props: { id: "con:local", title: "Localhost only", status: "active", rule: "Bind 127.0.0.1 only" },
    },
    {
      id: "dec:arch",
      label: "Decision",
      props: { id: "dec:arch", title: "Use sidecar", status: "accepted", rationale: "Keep core LLM-free" },
    },
    {
      id: "dec:draft",
      label: "Decision",
      props: { id: "dec:draft", title: "Draft ADR", status: "proposed", rationale: "Pending" },
    },
  ],
  edges: [
    { src: "act:1", type: "DEPENDS_ON", dst: "act:0", props: {} },
    { src: "act:1", type: "GOVERNED_BY", dst: "dec:arch", props: {} },
    { src: "act:1", type: "TOUCHES", dst: "dec:draft", props: {} },
  ],
};

const fakeStore = {} as unknown as GraphStore;

describe("queries-retriever deterministic primitives", () => {
  it("getNodeIndex returns compact 1-line items with last_seq and truncated summaries", async () => {
    vi.spyOn(queriesAudit, "exportCanonicalSnapshot").mockResolvedValueOnce(mockSnapshot);
    const res = await getNodeIndex(fakeStore, "demo");
    expect(res.graph).toBe("demo");
    expect(res.last_seq).toBe(42);
    expect(res.count).toBe(5);
    const act1 = res.items.find((i) => i.id === "act:1");
    expect(act1?.title).toBe("Build retriever");
    expect(act1?.summary.length).toBe(120);
    expect(act1?.summary.endsWith("...")).toBe(true);
  });

  it("hydrateNodes preserves canonical payloads, pins active Constraints/accepted Decisions, and expands 1-hop safety edges", async () => {
    vi.spyOn(queriesAudit, "exportCanonicalSnapshot").mockResolvedValueOnce(mockSnapshot);
    const res = await hydrateNodes(fakeStore, "demo", { node_ids: ["act:1", "act:missing"] });
    expect(res.last_seq).toBe(42);
    expect(res.requested_ids).toEqual(["act:1"]);
    expect(res.pinned_ids).toEqual(["con:local", "dec:arch"]);
    expect(res.expanded_ids).toEqual(["act:0"]);
    expect(res.nodes.map((n) => n.id)).toEqual(["act:0", "act:1", "con:local", "dec:arch"]);
    expect(res.edges.map((e) => `${e.src}->${e.type}->${e.dst}`)).toEqual([
      "act:1->DEPENDS_ON->act:0",
      "act:1->GOVERNED_BY->dec:arch",
    ]);
  });

  it("hydrateNodes respects include_pinned=false and include_safety_edges=false", async () => {
    vi.spyOn(queriesAudit, "exportCanonicalSnapshot").mockResolvedValueOnce(mockSnapshot);
    const res = await hydrateNodes(fakeStore, "demo", {
      node_ids: ["act:1"],
      include_pinned: false,
      include_safety_edges: false,
    });
    expect(res.pinned_ids).toEqual([]);
    expect(res.expanded_ids).toEqual([]);
    expect(res.nodes.map((n) => n.id)).toEqual(["act:1"]);
    expect(res.edges).toEqual([]);
  });
});
