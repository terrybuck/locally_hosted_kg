import { describe, expect, it } from "vitest";
import { formatError, formatOutput, projectFields } from "./format.js";
import { buildToolSchemaView, renderAgentInstructions, renderHelp } from "./prompts.js";
import { resolveCommandSpec } from "./commands.js";
import { KgCliError } from "./types.js";

describe("kg-cli output formatting, projection, and prompts", () => {
  it("projects requested fields on objects, arrays, and passes through primitives", () => {
    expect(projectFields({ id: "a", title: "T", extra: 1 }, ["id", "title"])).toEqual({
      id: "a",
      title: "T",
    });
    expect(
      projectFields(
        [{ id: "a", x: 1 }, { id: "b", x: 2 }, "raw"],
        ["id"],
      ),
    ).toEqual([{ id: "a" }, { id: "b" }, "raw"]);
    expect(projectFields("plain", ["id"])).toBe("plain");
    expect(projectFields({ a: 1 }, [])).toEqual({ a: 1 });
  });

  it("formats compact JSON, pretty JSON, and domain summaries", () => {
    expect(formatOutput({ a: 1 }, "compact")).toBe('{"a":1}');
    expect(formatOutput({ a: 1 }, "json")).toBe('{\n  "a": 1\n}');
    expect(formatOutput({ a: 1 }, "summary", "unknown_tool")).toBe('{\n  "a": 1\n}');

    const frontierText = formatOutput(
      {
        in_progress: [{ id: "act:1", title: "In Flight", priority: "p1", unlocks_count: 0 }],
        ready: [{ id: "act:2", title: "Next", unlocks_count: 3 }, {}, "raw-item"],
        blocked: [],
        containers: [{ id: "act:c", name: "Epic" }],
      },
      "summary",
      "get_frontier",
    );
    expect(frontierText).toContain("IN PROGRESS (1):");
    expect(frontierText).toContain("- act:1 [p1] In Flight\n");
    expect(frontierText).not.toContain("(unlocks 0)");
    expect(frontierText).toContain("- act:2 Next (unlocks 3)");
    expect(frontierText).toContain("- ?\n");
    expect(frontierText).toContain("- raw-item");
    expect(frontierText).toContain("- act:c Epic");
    expect(formatOutput({}, "summary", "get_frontier")).toBe("Frontier is empty.");

    const roadmapText = formatOutput(
      {
        placed: [{ id: "act:1", title: "First", priority: "p1" }],
        unplaced: [{ id: "act:2", title: "Backlog", priority: "p2" }],
      },
      "summary",
      "get_roadmap",
    );
    expect(roadmapText).toContain("ROADMAP (PRIORITY ORDER) (1):");
    expect(roadmapText).toContain("UNPLACED BACKLOG (1):");
    expect(formatOutput({}, "summary", "get_roadmap")).toBe("Roadmap is empty.");

    const graphsText = formatOutput(
      {
        graphs: [
          { graph: "demo_app", event_count: 10, in_sync: true },
          { graph: "resume", kind: "informational", log_events: 4, in_sync: true },
          { name: "g2" },
          "plain",
        ],
      },
      "summary",
      "list_graphs",
    );
    expect(graphsText).toContain("demo_app  events=10  synced=true");
    expect(graphsText).toContain("resume  kind=informational  events=4  synced=true");
    expect(graphsText).toContain("g2  events=?  synced=?");
    expect(graphsText).toContain("plain");
    expect(formatOutput({ graphs: [] }, "summary", "list_graphs")).toBe("No graphs found.");
    expect(formatOutput({}, "summary", "list_graphs")).toBe("No graphs found.");

    const searchText = formatOutput(
      {
        nodes: [
          { id: "act:1", label: "Action", status: "open", title: "Hello" },
          { id: "art:1", kind: "doc", name: "Readme" },
          { id: "n:1" },
          "x",
        ],
      },
      "summary",
      "search_nodes",
    );
    expect(searchText).toContain("act:1 [Action] (open) Hello");
    expect(searchText).toContain("art:1 [doc] Readme");
    expect(searchText).toContain("n:1 [Node]");
    expect(searchText).toContain("x");
    expect(formatOutput({ nodes: [] }, "summary", "search_nodes")).toBe("No matching nodes.");
    expect(formatOutput({}, "summary", "search_nodes")).toBe("No matching nodes.");

    expect(
      formatOutput(
        { proposed_decisions: [{ id: "dec:1", title: "Use HTTP" }], proposed_supersedes: [] },
        "summary",
        "get_pending_decisions",
      ),
    ).toContain("PROPOSED DECISIONS (1):");
    expect(formatOutput({}, "summary", "get_pending_decisions")).toBe("No pending decisions.");

    expect(
      formatOutput(
        { summary: { orphans: 0, label: "ok", clean: true, nested: { skip: 1 } } },
        "summary",
        "audit_graph",
      ),
    ).toBe("orphans=0  label=ok  clean=true");
    expect(formatOutput({ nested: { a: 1 } }, "summary", "audit_graph")).toBe('{"nested":{"a":1}}');

    const briefText = formatOutput(
      {
        health: { status: "ok", default_graph: "demo_app" },
        frontier: { ready: [{ id: "act:1", title: "Ready task" }] },
        pending_decisions: { proposed_decisions: [] },
        audit: { summary: { orphans: 0 } },
      },
      "summary",
      "brief",
    );
    expect(briefText).toContain("KG ok  graph=demo_app");
    expect(briefText).toContain("READY (1):");
    expect(briefText).toContain("No pending decisions.");
    expect(briefText).toContain("AUDIT: orphans=0");
    expect(formatOutput({ health: {} }, "summary", "brief")).toBe("KG unknown  graph=");
  });

  it("formats structured JSON errors for non-TTY agents and readable errors for TTY", () => {
    const err = new KgCliError("GUARDRAIL_ERROR", "Missing evidence", {
      exitCode: 1,
      hint: "Pass --evidence",
      details: { server_code: "EVIDENCE_REQUIRED" },
    });
    const nonTty = formatError(err, false);
    expect(nonTty.exitCode).toBe(1);
    expect(JSON.parse(nonTty.text)).toEqual({
      error: "GUARDRAIL_ERROR",
      message: "Missing evidence",
      hint: "Pass --evidence",
      details: { server_code: "EVIDENCE_REQUIRED" },
    });

    const tty = formatError(err, true);
    expect(tty.text).toContain("[kg:GUARDRAIL_ERROR] Missing evidence");
    expect(tty.text).toContain("Hint: Pass --evidence");

    const plainErr = formatError(new Error("boom"), true);
    expect(plainErr.exitCode).toBe(1);
    expect(plainErr.text).toBe("[kg:TOOL_ERROR] boom");
    expect(formatError("raw boom", false).text).toContain("raw boom");
  });

  it("renders concise help, agent prompt, and schema views", () => {
    const help = renderHelp();
    expect(help).toContain("SESSION, WORKSPACE (.kg/) & DISCOVERY:");
    expect(help).toContain("frontier");
    expect(help).toContain("set-status");

    const prompt = renderAgentInstructions();
    expect(prompt).toContain("kg brief --summary");
    expect(prompt).toContain("KG_ACTOR");

    const spec = resolveCommandSpec("frontier");
    const view = buildToolSchemaView(
      {
        name: "get_frontier",
        description: "Compute frontier",
        inputSchema: {
          type: "object",
          required: ["graph"],
          properties: { graph: { type: "string", description: "Graph name" } },
        },
      },
      spec,
    );
    expect(view.command).toBe("frontier");
    expect(view.parameters).toEqual([
      {
        name: "graph",
        flag: "--graph",
        type: "string",
        required: true,
        enum: undefined,
        default: undefined,
        description: "Graph name",
      },
    ]);

    const dynamicView = buildToolSchemaView({
      name: "future_tool",
      description: "New tool",
      inputSchema: {},
    });
    expect(dynamicView.command).toBe("call future_tool");
    expect(dynamicView.example).toBe("kg call future_tool --input '{}'");
  });
});
