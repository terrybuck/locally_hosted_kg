import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLogStore } from "./events.js";
import { GuardrailError } from "./guardrails.js";
import type { GraphEvent } from "./schema.js";
import {
  assertRestoreAllowed,
  classifyEventLogRelation,
  hasNewApprovalEvent,
  parseIncomingEventsJsonl,
} from "./store-restore.js";

function makeEvent(
  seq: number,
  graph = "demo",
  title = `Item ${seq}`,
  op: GraphEvent["op"] = "upsert_phase",
): GraphEvent {
  return {
    seq,
    ts: "2026-01-01T00:00:00.000Z",
    graph,
    actor: "agent:test",
    op,
    rationale: "test",
    payload:
      op === "approve_decision"
        ? { id: `dec:${seq}`, decision: "accepted", note: title }
        : { id: `phase:${seq}`, name: title, order: seq, status: "active", exit_criteria: [] },
  };
}

describe("store-restore & EventLogStore raw backup helpers", () => {
  const dirs: string[] = [];

  function makeDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "core-restore-test-"));
    dirs.push(d);
    return d;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("parses valid event logs and rejects malformed JSON, schema violations, seq gaps, and graph mismatch", () => {
    expect(parseIncomingEventsJsonl("", "demo")).toEqual({ events: [], normalizedJsonl: "" });

    const e1 = makeEvent(1);
    const e2 = makeEvent(2);
    const parsed = parseIncomingEventsJsonl(`${JSON.stringify(e1)}\n\n${JSON.stringify(e2)}\n`, "demo");
    expect(parsed.events).toHaveLength(2);
    expect(parsed.normalizedJsonl).toBe(`${JSON.stringify(e1)}\n${JSON.stringify(e2)}\n`);

    expect(() => parseIncomingEventsJsonl("{bad", "demo")).toThrow(GuardrailError);
    expect(() => parseIncomingEventsJsonl('{"seq":1}', "demo")).toThrow(/Schema violation/);
    expect(() => parseIncomingEventsJsonl(JSON.stringify(makeEvent(2)), "demo")).toThrow(/sequence gap/);
    expect(() => parseIncomingEventsJsonl(JSON.stringify(makeEvent(1, "other")), "demo")).toThrow(
      /belongs to graph 'other', expected 'demo'/,
    );
  });

  it("classifies in_sync, fast_forward, server_ahead, and diverged histories accurately", () => {
    const e1 = makeEvent(1);
    const e2 = makeEvent(2);
    const e2Alt = makeEvent(2, "demo", "Alt");

    expect(classifyEventLogRelation([], [])).toBe("in_sync");
    expect(classifyEventLogRelation([e1], [e1])).toBe("in_sync");
    expect(classifyEventLogRelation([e1], [e1, e2])).toBe("fast_forward");
    expect(classifyEventLogRelation([], [e1])).toBe("fast_forward");
    expect(classifyEventLogRelation([e1, e2], [e1])).toBe("server_ahead");
    expect(classifyEventLogRelation([e1, e2], [e1, e2Alt])).toBe("diverged");
  });

  it("enforces restore guardrails: empty restore, force policy, new approvals, server_ahead, and diverged", () => {
    const e1 = makeEvent(1);
    const e2 = makeEvent(2);
    const e2Alt = makeEvent(2, "demo", "Alt");
    const e2Approve = makeEvent(2, "demo", "Approved", "approve_decision");
    const e3 = makeEvent(3);

    expect(hasNewApprovalEvent([e1], [e1, e2])).toBe(false);
    expect(hasNewApprovalEvent([e1, e2Approve], [e1, e2Approve, e3])).toBe(false);
    expect(hasNewApprovalEvent([e1], [e1, e2Approve])).toBe(true);
    expect(hasNewApprovalEvent([e1, e2], [e1, e2Approve])).toBe(true);

    // Allowed host CLI calls (default allowForce=true, allowNewApprovals=true)
    expect(() => assertRestoreAllowed("demo", "fast_forward", [e1], [e1, e2])).not.toThrow();
    expect(() => assertRestoreAllowed("demo", "in_sync", [e1, e2], [e1, e2])).not.toThrow();
    expect(() =>
      assertRestoreAllowed("demo", "server_ahead", [e1, e2, e3], [e1], { force: true }),
    ).not.toThrow();
    expect(() =>
      assertRestoreAllowed("demo", "diverged", [e1, e2], [e1, e2Alt], { force: true }),
    ).not.toThrow();
    expect(() =>
      assertRestoreAllowed("demo", "fast_forward", [e1], [e1, e2Approve], { allowNewApprovals: true }),
    ).not.toThrow();

    // Empty restore over non-empty graph is ALWAYS rejected, even with force=true
    try {
      assertRestoreAllowed("demo", "server_ahead", [e1], [], { force: true, allowForce: true });
      expect.unreachable();
    } catch (err) {
      expect((err as GuardrailError).code).toBe("EMPTY_RESTORE_FORBIDDEN");
    }

    // HTTP policy blocks force=true and newly introduced approve_decision events
    try {
      assertRestoreAllowed("demo", "diverged", [e1, e2], [e1, e2Alt], {
        force: true,
        allowForce: false,
      });
      expect.unreachable();
    } catch (err) {
      expect((err as GuardrailError).code).toBe("FORCE_RESTORE_FORBIDDEN");
    }

    try {
      assertRestoreAllowed("demo", "fast_forward", [e1], [e1, e2Approve], {
        allowNewApprovals: false,
      });
      expect.unreachable();
    } catch (err) {
      expect((err as GuardrailError).code).toBe("APPROVAL_RESTORE_FORBIDDEN");
    }

    // Existing already-committed approvals in shared prefix are permitted on fast-forward
    expect(() =>
      assertRestoreAllowed("demo", "fast_forward", [e1, e2Approve], [e1, e2Approve, e3], {
        allowForce: false,
        allowNewApprovals: false,
      }),
    ).not.toThrow();

    // Conflict guardrails without force
    try {
      assertRestoreAllowed("demo", "server_ahead", [e1, e2, e3], [e1], { force: false });
      expect.unreachable();
    } catch (err) {
      expect((err as GuardrailError).code).toBe("SERVER_AHEAD");
    }
    try {
      assertRestoreAllowed("demo", "diverged", [e1, e2], [e1, e2Alt], { force: false });
      expect.unreachable();
    } catch (err) {
      expect((err as GuardrailError).code).toBe("HISTORY_DIVERGED");
    }
  });

  it("blocks seed_decision (non-proposed) and accepted link_nodes over HTTP restore while allowing proposed and host CLI", () => {
    const e1 = makeEvent(1);
    const seedImplicitAccepted: GraphEvent = {
      ...makeEvent(2, "demo", "Seeded", "seed_decision"),
      payload: { id: "dec:1", title: "Seeded ADR", rationale: "Bypass attempt" },
    };
    const seedExplicitAccepted: GraphEvent = {
      ...seedImplicitAccepted,
      payload: { ...seedImplicitAccepted.payload, status: "accepted" },
    };
    const seedProposed: GraphEvent = {
      ...seedImplicitAccepted,
      payload: { ...seedImplicitAccepted.payload, status: "proposed" },
    };
    const linkAccepted: GraphEvent = {
      ...makeEvent(2, "demo", "Link", "link_nodes"),
      payload: { src: "dec:2", dst: "dec:1", relation: "GOVERNED_BY", approval_state: "accepted" },
    };
    const linkSupersedesOmitted: GraphEvent = {
      ...makeEvent(2, "demo", "Link", "link_nodes"),
      payload: { src: "dec:2", dst: "dec:1", relation: "SUPERSEDES" },
    };
    const linkSupersedesProposed: GraphEvent = {
      ...linkSupersedesOmitted,
      payload: { src: "dec:2", dst: "dec:1", relation: "SUPERSEDES", approval_state: "proposed" },
    };
    const linkNormal: GraphEvent = {
      ...makeEvent(2, "demo", "Link", "link_nodes"),
      payload: { src: "act:2", dst: "act:1", relation: "DEPENDS_ON" },
    };

    expect(hasNewApprovalEvent([e1], [e1, seedImplicitAccepted])).toBe(true);
    expect(hasNewApprovalEvent([e1], [e1, seedExplicitAccepted])).toBe(true);
    expect(hasNewApprovalEvent([e1], [e1, seedProposed])).toBe(false);
    expect(hasNewApprovalEvent([e1], [e1, linkAccepted])).toBe(true);
    expect(hasNewApprovalEvent([e1], [e1, linkSupersedesOmitted])).toBe(true);
    expect(hasNewApprovalEvent([e1], [e1, linkSupersedesProposed])).toBe(true);
    expect(hasNewApprovalEvent([e1], [e1, linkNormal])).toBe(false);

    for (const bypassEv of [
      seedImplicitAccepted,
      seedExplicitAccepted,
      linkAccepted,
      linkSupersedesOmitted,
      linkSupersedesProposed,
    ]) {
      try {
        assertRestoreAllowed("demo", "fast_forward", [e1], [e1, bypassEv], {
          allowForce: false,
          allowNewApprovals: false,
        });
        expect.unreachable();
      } catch (err) {
        expect((err as GuardrailError).code).toBe("APPROVAL_RESTORE_FORBIDDEN");
      }
      expect(() =>
        assertRestoreAllowed("demo", "fast_forward", [e1], [e1, bypassEv], {
          allowNewApprovals: true,
        }),
      ).not.toThrow();
    }

    expect(() =>
      assertRestoreAllowed("demo", "fast_forward", [e1], [e1, seedProposed], {
        allowForce: false,
        allowNewApprovals: false,
      }),
    ).not.toThrow();
    expect(() =>
      assertRestoreAllowed("demo", "fast_forward", [e1], [e1, linkNormal], {
        allowForce: false,
        allowNewApprovals: false,
      }),
    ).not.toThrow();
  });

  it("reads, replaces, removes, and clears raw graph files via EventLogStore", () => {
    const dir = makeDir();
    const log = new EventLogStore(dir);
    expect(log.readRawEvents("demo")).toBe("");

    const raw = `${JSON.stringify(makeEvent(1))}\n`;
    log.replaceEvents("demo", raw);
    expect(log.readRawEvents("demo")).toBe(raw);
    expect(log.getLastSeq("demo")).toBe(1);

    log.writeSnapshot("demo", {
      graph: "demo",
      last_seq: 1,
      generated_at: "2026-01-01T00:00:00.000Z",
      counts: { nodes: 0, edges: 0 },
      nodes: [],
      edges: [],
    });
    expect(fs.existsSync(log.snapshotPath("demo"))).toBe(true);

    log.removeEvents("demo");
    expect(log.readRawEvents("demo")).toBe("");
    expect(fs.existsSync(log.snapshotPath("demo"))).toBe(true);

    log.replaceEvents("demo", raw);
    log.clearGraphFiles("demo");
    expect(log.readRawEvents("demo")).toBe("");
    expect(fs.existsSync(log.snapshotPath("demo"))).toBe(false);
  });
});
