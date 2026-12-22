import { describe, expect, it, vi } from "vitest";
import { ActionPayloadSchema, DeadlineSchema, UpdateActionPayloadSchema } from "./schema.js";
import { prioritySort } from "./queries-helpers.js";
import { computeRoadmapOrder, getRoadmap, resolveRoadmapPlacement } from "./queries-roadmap.js";
import type { GraphStore } from "./store.js";

describe("roadmap schema fields", () => {
  it("accepts valid YYYY-MM-DD deadlines and rejects invalid formats", () => {
    expect(DeadlineSchema.parse("2026-06-15")).toBe("2026-06-15");
    expect(() => DeadlineSchema.parse("06/15/2026")).toThrow();
    expect(() => DeadlineSchema.parse("not-a-date")).toThrow();
  });

  it("supports roadmap_order and deadline on Action payloads", () => {
    const created = ActionPayloadSchema.parse({
      id: "act:rm-1",
      title: "Interactive roadmap",
      kind: "slice",
      roadmap_order: 100,
      deadline: "2026-07-01",
    });
    expect(created.roadmap_order).toBe(100);
    expect(created.deadline).toBe("2026-07-01");

    const cleared = UpdateActionPayloadSchema.parse({
      id: "act:rm-1",
      roadmap_order: null,
      deadline: null,
    });
    expect(cleared.roadmap_order).toBeNull();
    expect(cleared.deadline).toBeNull();
  });
});

describe("prioritySort with roadmap_order", () => {
  it("orders placed items by roadmap_order ascending before unplaced items", () => {
    const items = [
      { id: "act:unplaced-p0", priority: "p0" },
      { id: "act:placed-2", priority: "p1", roadmap_order: 200 },
      { id: "act:placed-1", priority: "p3", roadmap_order: 100 },
      { id: "act:unplaced-p2", priority: "p2", roadmap_order: null },
    ];
    items.sort(prioritySort);
    expect(items.map((i) => i.id)).toEqual([
      "act:placed-1",
      "act:placed-2",
      "act:unplaced-p0",
      "act:unplaced-p2",
    ]);
  });

  it("falls back to priority and id when roadmap_order ties", () => {
    const items = [
      { id: "act:b", priority: "p2", roadmap_order: 100 },
      { id: "act:a", priority: "p1", roadmap_order: 100 },
    ];
    items.sort(prioritySort);
    expect(items.map((i) => i.id)).toEqual(["act:a", "act:b"]);
  });
});

describe("computeRoadmapOrder", () => {
  const placed = [
    { id: "act:first", roadmap_order: 100 },
    { id: "act:second", roadmap_order: 200 },
    { id: "act:third", roadmap_order: 300 },
  ];

  it("returns null when unplace is true", () => {
    expect(computeRoadmapOrder(placed, { action_id: "act:first", unplace: true })).toBeNull();
  });

  it("returns explicit order when provided", () => {
    expect(computeRoadmapOrder(placed, { action_id: "act:new", order: 42 })).toBe(42);
  });

  it("computes midpoint before a middle item and step before the first item", () => {
    expect(computeRoadmapOrder(placed, { action_id: "act:new", before_id: "act:second" })).toBe(150);
    expect(computeRoadmapOrder(placed, { action_id: "act:new", before_id: "act:first" })).toBe(50);
  });

  it("computes midpoint after a middle item and step after the last item", () => {
    expect(computeRoadmapOrder(placed, { action_id: "act:new", after_id: "act:first" })).toBe(150);
    expect(computeRoadmapOrder(placed, { action_id: "act:new", after_id: "act:third" })).toBe(350);
  });

  it("appends to the end when no anchor is given", () => {
    expect(computeRoadmapOrder(placed, { action_id: "act:new" })).toBe(400);
    expect(computeRoadmapOrder([], { action_id: "act:new" })).toBe(100);
  });

  it("throws when before_id or after_id anchor is not placed", () => {
    expect(() => computeRoadmapOrder(placed, { action_id: "act:new", before_id: "act:missing" })).toThrow(
      /not placed/i,
    );
    expect(() => computeRoadmapOrder(placed, { action_id: "act:new", after_id: "act:missing" })).toThrow(
      /not placed/i,
    );
  });
});

describe("getRoadmap and resolveRoadmapPlacement", () => {
  function makeMockStore(exists: boolean, actionRows: Record<string, unknown>[], depRows: Record<string, unknown>[]): GraphStore {
    let call = 0;
    return {
      db: { list: vi.fn(async () => (exists ? ["demo"] : [])) },
      queryRows: vi.fn(async (_graph: string, query: string) => {
        call++;
        if (query.includes("MATCH (a:Action)") && query.includes("roadmap_order")) return actionRows;
        if (query.includes("MATCH (a:Action)-[r:DEPENDS_ON]->(b:Action)")) return depRows;
        if (call > 0 && query.includes("MATCH (a:Action)-[:DEPENDS_ON]->(d)")) return [];
        return [];
      }),
    } as unknown as GraphStore;
  }

  it("returns empty roadmap when graph does not exist", async () => {
    const store = makeMockStore(false, [], []);
    const res = await getRoadmap(store, "demo");
    expect(res.summary).toEqual({ placed: 0, unplaced: 0, done: 0 });
    expect(res.placed).toEqual([]);
    expect(res.unplaced).toEqual([]);
  });

  it("splits placed and unplaced active actions and filters dependency edges", async () => {
    const store = makeMockStore(
      true,
      [
        {
          id: "act:b",
          title: "Second",
          kind: "slice",
          priority: "p1",
          status: "open",
          origin: "human",
          roadmap_order: 200,
          deadline: "2026-08-01",
          phases: ["phase:mvp"],
          parent_actions: [],
          open_children_count: 0,
          superseded_by_count: 0,
        },
        {
          id: "act:a",
          title: "First",
          kind: "slice",
          priority: "p2",
          status: "in_progress",
          origin: "human",
          roadmap_order: 100,
          deadline: null,
          phases: ["phase:mvp"],
          parent_actions: [],
          open_children_count: 0,
          superseded_by_count: 0,
        },
        {
          id: "act:idea",
          title: "Unplaced Idea",
          kind: "slice",
          priority: "p0",
          status: "open",
          origin: "agent",
          roadmap_order: null,
          deadline: null,
          phases: [],
          parent_actions: [],
          open_children_count: 0,
          superseded_by_count: 0,
        },
      ],
      [
        { src: "act:b", dst: "act:a", reason: "needs first" },
        { src: "act:b", dst: "act:done-old", reason: "archived" },
      ],
    );
    const res = await getRoadmap(store, "demo");
    expect(res.summary).toEqual({ placed: 2, unplaced: 1, done: 0 });
    expect(res.placed.map((a) => a.id)).toEqual(["act:a", "act:b"]);
    expect(res.placed[1].deadline).toBe("2026-08-01");
    expect(res.unplaced.map((a) => a.id)).toEqual(["act:idea"]);
    expect(res.dependencies).toEqual([{ src: "act:b", dst: "act:a", reason: "needs first" }]);

    const computed = await resolveRoadmapPlacement(store, "demo", {
      action_id: "act:idea",
      before_id: "act:b",
    });
    expect(computed).toBe(150);
    expect(await resolveRoadmapPlacement(store, "demo", { action_id: "act:a", unplace: true })).toBeNull();
    expect(await resolveRoadmapPlacement(store, "demo", { action_id: "act:a", order: 50 })).toBe(50);
  });
});
