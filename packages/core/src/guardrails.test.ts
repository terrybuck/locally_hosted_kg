import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLogStore, canonicalizeSnapshot } from "./events.js";
import {
  GuardrailError,
  assertEvidenceForDone,
  assertNotSelfLoop,
  assertReadOnlyCypher,
  assertValidEdgeEndpoints,
  stripCypherLiteralsAndComments,
} from "./guardrails.js";
import {
  extractPrimaryLabel,
  positiveLimitOrDefault,
  positiveLimitOrUndefined,
  prioritySort,
  sliceIfLimited,
} from "./queries-helpers.js";

function expectGuardrail(fn: () => unknown, code: string, msgSubstring?: string): void {
  try {
    fn();
    expect.unreachable(`Expected GuardrailError(${code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(GuardrailError);
    const ge = err as GuardrailError;
    expect(ge.name).toBe("GuardrailError");
    expect(ge.code).toBe(code);
    expect(ge.message.trim().length).toBeGreaterThan(0);
    if (msgSubstring) {
      expect(ge.message).toContain(msgSubstring);
    }
  }
}

describe("guardrails unit tests", () => {
  it("allows valid edge endpoints and rejects invalid combinations with error code and allowed list", () => {
    expect(() => assertValidEdgeEndpoints("PART_OF", "Action", "Action")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("PART_OF", "Action", "Phase")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("PART_OF", "Artifact", "Artifact")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("DEPENDS_ON", "Action", "Action")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("DEPENDS_ON", "Action", "Decision")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("SUPERSEDES", "Decision", "Decision")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("SUPERSEDES", "Action", "Action")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("GOVERNED_BY", "Action", "Decision")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("GOVERNED_BY", "Action", "Constraint")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("TOUCHES", "Action", "Artifact")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("IMPLEMENTS", "Artifact", "Decision")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("IMPLEMENTS", "Action", "Decision")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("DISCOVERED_IN", "Finding", "Action")).not.toThrow();
    expect(() => assertValidEdgeEndpoints("DISCOVERED_IN", "Finding", "Artifact")).not.toThrow();

    expectGuardrail(() => assertValidEdgeEndpoints("DEPENDS_ON", "Action", "Phase"), "INVALID_EDGE_ENDPOINTS", ", ");
    expectGuardrail(() => assertValidEdgeEndpoints("DEPENDS_ON", "Phase", "Action"), "INVALID_EDGE_ENDPOINTS", "Action->Action");
    expectGuardrail(() => assertValidEdgeEndpoints("TOUCHES", "Decision", "Artifact"), "INVALID_EDGE_ENDPOINTS", "Action->Artifact");
    expectGuardrail(() => assertValidEdgeEndpoints("DISCOVERED_IN", "Action", "Finding"), "INVALID_EDGE_ENDPOINTS", "Finding->Action");
  });

  it("rejects self-loops with SELF_LOOP_FORBIDDEN", () => {
    expect(() => assertNotSelfLoop("act:1", "act:2", "DEPENDS_ON")).not.toThrow();
    expectGuardrail(() => assertNotSelfLoop("act:1", "act:1", "DEPENDS_ON"), "SELF_LOOP_FORBIDDEN", "act:1");
  });

  it("requires non-empty evidence when transitioning Action to done", () => {
    expectGuardrail(() => assertEvidenceForDone("done", undefined), "EVIDENCE_REQUIRED", "evidence");
    expectGuardrail(() => assertEvidenceForDone("done", ""), "EVIDENCE_REQUIRED", "evidence");
    expectGuardrail(() => assertEvidenceForDone("done", "   "), "EVIDENCE_REQUIRED", "evidence");
    expect(() => assertEvidenceForDone("done", "commit:abc123")).not.toThrow();
    expect(() => assertEvidenceForDone("open", undefined)).not.toThrow();
  });

  it("strips Cypher comments, escaped strings, and backtick identifiers accurately", () => {
    expect(stripCypherLiteralsAndComments("MATCH (a) // trailing")).toBe("MATCH (a)  ");
    expect(stripCypherLiteralsAndComments("A//c\nB")).toBe("A \nB");
    expect(stripCypherLiteralsAndComments("MATCH /* block */ (a) RETURN a")).toBe("MATCH   (a) RETURN a");
    expect(stripCypherLiteralsAndComments("A/*/*x*/B")).toBe("A B");
    expect(stripCypherLiteralsAndComments(`MATCH (a {t: 'it\\'s /* ok */'}) RETURN a`)).toBe(
      "MATCH (a {t:  '' }) RETURN a",
    );
    expect(stripCypherLiteralsAndComments(`MATCH (a {t: "say \\"hi\\""}) RETURN a`)).toBe(
      "MATCH (a {t:  '' }) RETURN a",
    );
    expect(stripCypherLiteralsAndComments("MATCH (n:`my``label`) RETURN n")).toBe(
      "MATCH (n: my`label ) RETURN n",
    );

    expectGuardrail(() => stripCypherLiteralsAndComments("MATCH /* unterminated"), "UNTERMINATED_COMMENT", "block comment");
    expectGuardrail(() => stripCypherLiteralsAndComments("MATCH /*/"), "UNTERMINATED_COMMENT", "block comment");
    expectGuardrail(() => stripCypherLiteralsAndComments("MATCH (a {t: 'unterminated"), "UNTERMINATED_STRING", "string literal");
    expectGuardrail(() => stripCypherLiteralsAndComments('MATCH (a {t: "unterminated'), "UNTERMINATED_STRING", "string literal");
    expectGuardrail(() => stripCypherLiteralsAndComments("MATCH (n:`unterminated"), "UNTERMINATED_IDENT", "backtick");
  });

  it("enforces read-only Cypher and blocks bypasses, empty queries, semicolons, _Meta, and write keywords", () => {
    expect(() => assertReadOnlyCypher("MATCH (a:Action) RETURN a.id")).not.toThrow();
    expect(() => assertReadOnlyCypher("match (a:Action) return a.id")).not.toThrow();
    expect(() =>
      assertReadOnlyCypher("MATCH (a:Action) WHERE a.title CONTAINS 'CREATE DELETE' RETURN a.id"),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyCypher("// MERGE comment\n/* DROP */\nMATCH (a:Action) RETURN count(a)"),
    ).not.toThrow();

    expectGuardrail(() => assertReadOnlyCypher("   "), "EMPTY_CYPHER", "empty");
    expectGuardrail(
      () => assertReadOnlyCypher("WITH '/*' AS a call db.labels() YIELD label /* ' */ RETURN label"),
      "CYPHER_WRITE_FORBIDDEN",
      "CALL",
    );
    expectGuardrail(() => assertReadOnlyCypher("MATCH (m:_Meta) RETURN m"), "CYPHER_INTERNAL_LABEL_FORBIDDEN", "_Meta");
    expectGuardrail(() => assertReadOnlyCypher("MATCH (m:`_Meta`) RETURN m"), "CYPHER_INTERNAL_LABEL_FORBIDDEN", "_Meta");
    expectGuardrail(
      () => assertReadOnlyCypher("MATCH (a:Action) RETURN a; MATCH (b) RETURN b"),
      "CYPHER_MULTI_STATEMENT_FORBIDDEN",
      "semicolon",
    );
    expectGuardrail(() => assertReadOnlyCypher("MATCH (n:Action)"), "CYPHER_RETURN_REQUIRED", "RETURN");

    for (const kw of [
      "create",
      "merge",
      "set",
      "delete",
      "detach",
      "remove",
      "drop",
      "call",
      "load",
      "foreach",
      "explain",
      "profile",
    ]) {
      expectGuardrail(
        () => assertReadOnlyCypher(`MATCH (n) ${kw} n RETURN n`),
        "CYPHER_WRITE_FORBIDDEN",
        kw.toUpperCase(),
      );
    }
  });

  it("canonicalizes snapshots deterministically including null props, arrays, undefined keys, and sort ties", () => {
    const a = canonicalizeSnapshot({
      graph: "test",
      last_seq: 2,
      generated_at: "2026-01-01T00:00:00.000Z",
      counts: { nodes: 99, edges: 99 },
      nodes: [
        {
          id: "n:2",
          label: "Decision",
          props: { z: null, nested: { b: 2, a: 1, skip: undefined }, arr: [{ y: 1, x: 2 }, 3] },
        },
        { id: "n:2", label: "Action", props: { b: 1 } },
        { id: "n:1", label: "Phase", props: { b: 1, a: 0 } },
      ],
      edges: [
        { src: "n:3", type: "PART_OF", dst: "n:1", props: { a: 1 } },
        { src: "n:2", type: "TOUCHES", dst: "n:3", props: { k: 1, a: 2 } },
        { src: "n:2", type: "PART_OF", dst: "n:2", props: {} },
        { src: "n:2", type: "PART_OF", dst: "n:1", props: { a: 1 } },
      ],
    });
    const b = canonicalizeSnapshot({
      graph: "test",
      last_seq: 2,
      generated_at: "2026-01-01T00:00:00.000Z",
      counts: { nodes: 0, edges: 0 },
      nodes: [
        { id: "n:1", label: "Phase", props: { a: 0, b: 1 } },
        { id: "n:2", label: "Action", props: { b: 1 } },
        {
          id: "n:2",
          label: "Decision",
          props: { arr: [{ x: 2, y: 1 }, 3], nested: { a: 1, b: 2 }, z: null },
        },
      ],
      edges: [
        { src: "n:2", type: "PART_OF", dst: "n:1", props: { a: 1 } },
        { src: "n:2", type: "PART_OF", dst: "n:2", props: {} },
        { src: "n:2", type: "TOUCHES", dst: "n:3", props: { a: 2, k: 1 } },
        { src: "n:3", type: "PART_OF", dst: "n:1", props: { a: 1 } },
      ],
    });
    expect(a.counts).toEqual({ nodes: 3, edges: 4 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.nodes[2].props.z).toBeNull();
    expect(Array.isArray(a.nodes[2].props.arr)).toBe(true);
    expect(a.edges.map((e) => `${e.src}:${e.type}:${e.dst}`)).toEqual([
      "n:2:PART_OF:n:1",
      "n:2:PART_OF:n:2",
      "n:2:TOUCHES:n:3",
      "n:3:PART_OF:n:1",
    ]);
  });

  it("handles query helper edge cases cleanly", () => {
    expect(prioritySort({ priority: "p0", id: "b" }, { priority: "p1", id: "a" })).toBeLessThan(0);
    expect(prioritySort({ priority: "p1", id: "a" }, { priority: "p1", id: "b" })).toBeLessThan(0);
    expect(prioritySort({ priority: "unknown", id: "a" }, { priority: "p3", id: "z" })).toBeGreaterThan(0);

    expect(extractPrimaryLabel(["_Internal", "Action"])).toBe("Action");
    expect(extractPrimaryLabel(["_Internal"])).toBe("Unknown");
    expect(extractPrimaryLabel(null)).toBe("Unknown");

    expect(positiveLimitOrUndefined(undefined)).toBeUndefined();
    expect(positiveLimitOrUndefined(0)).toBeUndefined();
    expect(positiveLimitOrUndefined(-5)).toBeUndefined();
    expect(positiveLimitOrUndefined(10)).toBe(10);

    expect(positiveLimitOrDefault(undefined, 50)).toBe(50);
    expect(positiveLimitOrDefault(0, 50)).toBe(50);
    expect(positiveLimitOrDefault(-2, 50)).toBe(50);
    expect(positiveLimitOrDefault(12, 50)).toBe(12);

    expect(sliceIfLimited([1, 2, 3], undefined)).toEqual([1, 2, 3]);
    expect(sliceIfLimited([1, 2, 3], 2)).toEqual([1, 2]);
  });
});

describe("EventLogStore unit tests", () => {
  const dirs: string[] = [];
  function makeTmpDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-graphs-events-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("handles missing dirs, sorted directory listing, append, read, tail getLastSeq, and snapshot writing", () => {
    const base = makeTmpDir();
    const missing = new EventLogStore(path.join(base, "nonexistent"));
    expect(missing.listGraphDirs()).toEqual([]);

    const log = new EventLogStore(base);
    expect(() => log.graphDir("bad name!")).toThrow();
    expect(log.readEvents("g1")).toEqual([]);
    expect(log.getLastSeq("g1")).toBe(0);

    fs.mkdirSync(path.join(base, "zeta"));
    fs.mkdirSync(path.join(base, "alpha"));
    fs.mkdirSync(path.join(base, "beta"));
    fs.mkdirSync(path.join(base, "bad name!"));
    fs.writeFileSync(path.join(base, "stray.txt"), "hi");
    expect(log.listGraphDirs()).toEqual(["alpha", "beta", "zeta"]);

    fs.writeFileSync(log.eventsPath("alpha"), "");
    expect(log.getLastSeq("alpha")).toBe(0);
    fs.writeFileSync(log.eventsPath("alpha"), "   \n\r\n  ");
    expect(log.getLastSeq("alpha")).toBe(0);

    const ev1 = {
      seq: 1,
      ts: "2026-01-01T00:00:00.000Z",
      graph: "alpha",
      actor: "test",
      op: "upsert_phase" as const,
      rationale: "seed",
      payload: { id: "phase:1", name: "P1", order: 1 },
    };
    fs.unlinkSync(log.eventsPath("alpha"));
    expect(() => log.appendEvent({ ...ev1, seq: 0 })).toThrow();
    log.appendEvent(ev1);
    const rawLog = fs.readFileSync(log.eventsPath("alpha"), "utf8");
    expect(rawLog.endsWith("\n")).toBe(true);
    expect(log.getLastSeq("alpha")).toBe(1);
    expect(log.readEvents("alpha")).toEqual([ev1]);

    // Blank lines and \n-only lines are ignored cleanly
    fs.appendFileSync(log.eventsPath("alpha"), "   \n" + JSON.stringify({ ...ev1, seq: 2 }) + "\n   \n");
    expect(log.getLastSeq("alpha")).toBe(2);
    expect(log.readEvents("alpha").map((e) => e.seq)).toEqual([1, 2]);

    const snapPath = log.writeSnapshot("alpha", {
      graph: "alpha",
      last_seq: 2,
      generated_at: "2026-01-01T00:00:00.000Z",
      counts: { nodes: 1, edges: 0 },
      nodes: [{ id: "phase:1", label: "Phase", props: { b: 2, a: 1 } }],
      edges: [],
    });
    const rawSnap = fs.readFileSync(snapPath, "utf8");
    expect(rawSnap.endsWith("\n")).toBe(true);
    expect(rawSnap).toContain('\n  "graph": "alpha"');
    const written = JSON.parse(rawSnap);
    expect(written.last_seq).toBe(2);
    expect(Object.keys(written.nodes[0].props)).toEqual(["a", "b"]);
  });

  it("rejects malformed JSON and sequence gaps, and handles huge >64KB logs and invalid tail seq values", () => {
    const base = makeTmpDir();
    const log = new EventLogStore(base);
    fs.mkdirSync(log.graphDir("bad"), { recursive: true });

    fs.writeFileSync(log.eventsPath("bad"), "{not-json}\n");
    try {
      log.readEvents("bad");
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).toMatch(/Invalid JSON.*line 1/);
      expect((err as Error & { cause?: unknown }).cause).toBeInstanceOf(Error);
    }

    const gapEv = {
      seq: 2,
      ts: "2026-01-01T00:00:00.000Z",
      graph: "bad",
      actor: "test",
      op: "upsert_phase",
      rationale: "gap",
      payload: { id: "phase:1" },
    };
    fs.writeFileSync(log.eventsPath("bad"), JSON.stringify(gapEv) + "\n");
    expect(() => log.readEvents("bad")).toThrow(/Event sequence gap.*expected seq 1, got 2/);

    // Multi-event > 64KB file ensures tail read reads from (fileSize - chunkSize) and finds seq 2!
    const ev1 = {
      seq: 1,
      ts: "2026-01-01T00:00:00.000Z",
      graph: "huge",
      actor: "test",
      op: "upsert_phase" as const,
      rationale: "big payload 1",
      payload: { id: "phase:big1", padding: "x".repeat(70_000) },
    };
    const ev2 = {
      seq: 2,
      ts: "2026-01-01T00:00:01.000Z",
      graph: "huge",
      actor: "test",
      op: "upsert_phase" as const,
      rationale: "big payload 2",
      payload: { id: "phase:big2", padding: "y".repeat(70_000) },
    };
    log.appendEvent(ev1);
    log.appendEvent(ev2);
    expect(log.getLastSeq("huge")).toBe(2);

    // Invalid seq types (0, 1.5, string) in tail reject via readEvents fallback
    for (const [name, badSeq] of [
      ["zero", 0],
      ["float", 1.5],
      ["str", "1"],
    ] as const) {
      fs.mkdirSync(log.graphDir(name), { recursive: true });
      fs.writeFileSync(log.eventsPath(name), JSON.stringify({ seq: badSeq }) + "\n");
      expect(() => log.getLastSeq(name)).toThrow();
    }
  });

  it("reclaims stale locks, enforces lock timeout, preserves replaced locks, and propagates non-EEXIST errors", async () => {
    const base = makeTmpDir();
    const fastLog = new EventLogStore(base, { staleLockMs: 5_000, lockTimeoutMs: 80, pollIntervalMs: 10 });
    fs.mkdirSync(fastLog.graphDir("g1"), { recursive: true });
    const lockFile = fastLog.lockPath("g1");

    // Fresh lock times out after ~80ms
    fs.writeFileSync(lockFile, "other-process:1");
    const t0 = Date.now();
    await expect(fastLog.withFileLock("g1", async () => "never")).rejects.toThrow(
      /Timed out waiting for cross-process graph lock/,
    );
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    expect(fs.existsSync(lockFile)).toBe(true);

    // Stale lock reclaimed automatically; lock file contains non-empty token while held
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockFile, oldTime, oldTime);
    const val = await fastLog.withFileLock("g1", async () => {
      const content = fs.readFileSync(lockFile, "utf8");
      expect(content.length).toBeGreaterThan(5);
      return "acquired";
    });
    expect(val).toBe("acquired");
    expect(fs.existsSync(lockFile)).toBe(false);

    // If another process replaced the lock token, releaseFileLock must NOT unlink their lock
    await fastLog.withFileLock("g1", async () => {
      fs.writeFileSync(lockFile, "foreign-token");
    });
    expect(fs.readFileSync(lockFile, "utf8")).toBe("foreign-token");
    fs.unlinkSync(lockFile);

    // If lock file was externally removed before finally, release does not throw
    const ok2 = await fastLog.withFileLock("g1", async () => {
      fs.unlinkSync(lockFile);
      return 42;
    });
    expect(ok2).toBe(42);
  });
});
