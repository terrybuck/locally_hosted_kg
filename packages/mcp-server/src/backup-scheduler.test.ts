import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventLogStore, type GraphStore } from "@repo-graphs/core";
import {
  DEFAULT_BACKUP_CRON,
  formatMinuteKey,
  matchesCron,
  parseCronExpression,
  resolveBackupScheduleConfig,
  runScheduledBackupPass,
  startBackupScheduler,
} from "./backup-scheduler.js";

function makeTempGraphsDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "kg-backup-sched-"));
}

function makeMockStore(
  graphsDir: string,
  graphSeqs: Record<string, number>,
  overrides?: {
    failGraphs?: Record<string, unknown>;
    listImpl?: () => Promise<string[]>;
    onSync?: (graph: string) => void | Promise<void>;
  },
): GraphStore {
  const eventLog = new EventLogStore(graphsDir);
  const graphNames = Object.keys(graphSeqs);
  const getLastSeqSpy = vi.spyOn(eventLog, "getLastSeq").mockImplementation((g) => graphSeqs[g] ?? 0);
  void getLastSeqSpy;

  return {
    db: {
      list: overrides?.listImpl ?? vi.fn(async () => graphNames),
    },
    eventLog,
    withGraphLock: vi.fn(async (g: string, fn: () => Promise<unknown>) => {
      if (overrides?.failGraphs && g in overrides.failGraphs) {
        throw overrides.failGraphs[g];
      }
      return fn();
    }),
    ensureGraphSyncedUnlocked: vi.fn(async (g: string) => {
      await overrides?.onSync?.(g);
      return { replayed: false, last_seq: graphSeqs[g] ?? 0 };
    }),
    queryRows: vi.fn(async () => []),
    getDbLastSeq: vi.fn(async (g: string) => graphSeqs[g] ?? 0),
  } as unknown as GraphStore;
}

describe("backup-scheduler cron parsing & matching", () => {
  it("parses wildcards, steps, ranges, comma lists, and Sunday=7", () => {
    const s1 = parseCronExpression("*/15 2,14 1-3 1,12 5-7");
    expect(s1.expression).toBe("*/15 2,14 1-3 1,12 5-7");
    expect([...s1.minutes]).toEqual([0, 15, 30, 45]);
    expect([...s1.hours]).toEqual([2, 14]);
    expect([...s1.daysOfMonth]).toEqual([1, 2, 3]);
    expect([...s1.months]).toEqual([1, 12]);
    expect([...s1.daysOfWeek].sort((a, b) => a - b)).toEqual([0, 5, 6]);
    expect(s1.domWildcard).toBe(false);
    expect(s1.dowWildcard).toBe(false);

    const s2 = parseCronExpression("10-20/5 * * * 7");
    expect([...s2.minutes]).toEqual([10, 15, 20]);
    expect([...s2.daysOfWeek]).toEqual([0]);
    expect(s2.domWildcard).toBe(true);
    expect(s2.dowWildcard).toBe(false);
  });

  it("rejects malformed cron expressions and out-of-range values", () => {
    expect(() => parseCronExpression("0 2 * *")).toThrow(/expected 5 fields/);
    expect(() => parseCronExpression("0 2 * * * *")).toThrow(/expected 5 fields/);
    expect(() => parseCronExpression("abc 2 * * *")).toThrow(/Invalid cron number/);
    expect(() => parseCronExpression("60 2 * * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("0 24 * * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("0 2 0 * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("0 2 32 * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("0 2 * 0 *")).toThrow(/out of range/);
    expect(() => parseCronExpression("0 2 * 13 *")).toThrow(/out of range/);
    expect(() => parseCronExpression("0 2 * * 8")).toThrow(/out of range/);
    expect(() => parseCronExpression("5-2 * * * *")).toThrow(/start > end/);
    expect(() => parseCronExpression("1-2-3 * * * *")).toThrow(/Invalid cron range/);
    expect(() => parseCronExpression("*/0 * * * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("*/60 * * * *")).toThrow(/out of range/);
    expect(() => parseCronExpression("1/2/3 * * * *")).toThrow(/Invalid cron segment/);
  });

  it("resolves config from env with default, disable keywords, and custom cron", () => {
    const def = resolveBackupScheduleConfig({});
    expect(def.enabled).toBe(true);
    expect(def.expression).toBe(DEFAULT_BACKUP_CRON);
    expect(def.schedule).not.toBeNull();

    const blank = resolveBackupScheduleConfig({ KG_BACKUP_CRON: "   " });
    expect(blank.enabled).toBe(true);
    expect(blank.expression).toBe(DEFAULT_BACKUP_CRON);

    for (const val of ["off", "OFF", "disabled", "none", "false"]) {
      const disabled = resolveBackupScheduleConfig({ KG_BACKUP_CRON: val });
      expect(disabled).toEqual({ enabled: false, expression: null, schedule: null });
    }

    const custom = resolveBackupScheduleConfig({ KG_BACKUP_CRON: "  30 4 * * 1-5  " });
    expect(custom.enabled).toBe(true);
    expect(custom.expression).toBe("30 4 * * 1-5");

    expect(() => resolveBackupScheduleConfig({ KG_BACKUP_CRON: "bad cron" })).toThrow();
  });

  it("matches dates accurately including standard DOM/DOW OR semantics", () => {
    const daily = parseCronExpression("0 2 * * *");
    expect(matchesCron(daily, new Date(2026, 5, 15, 2, 0))).toBe(true);
    expect(matchesCron(daily, new Date(2026, 5, 15, 2, 1))).toBe(false);
    expect(matchesCron(daily, new Date(2026, 5, 15, 3, 0))).toBe(false);

    const janOnly = parseCronExpression("0 2 * 1 *");
    expect(matchesCron(janOnly, new Date(2026, 0, 15, 2, 0))).toBe(true);
    expect(matchesCron(janOnly, new Date(2026, 1, 15, 2, 0))).toBe(false);

    // 2026-06-15 is Monday (day 1), 2026-06-01 is Monday (day 1), 2026-06-02 is Tuesday (day 2)
    const bothRestricted = parseCronExpression("0 2 15 * 2");
    expect(matchesCron(bothRestricted, new Date(2026, 5, 15, 2, 0))).toBe(true); // DOM matches
    expect(matchesCron(bothRestricted, new Date(2026, 5, 2, 2, 0))).toBe(true); // DOW matches
    expect(matchesCron(bothRestricted, new Date(2026, 5, 3, 2, 0))).toBe(false); // neither matches

    const domOnly = parseCronExpression("0 2 15 * *");
    expect(matchesCron(domOnly, new Date(2026, 5, 15, 2, 0))).toBe(true);
    expect(matchesCron(domOnly, new Date(2026, 5, 16, 2, 0))).toBe(false);

    const dowOnly = parseCronExpression("0 2 * * 1");
    expect(matchesCron(dowOnly, new Date(2026, 5, 15, 2, 0))).toBe(true);
    expect(matchesCron(dowOnly, new Date(2026, 5, 16, 2, 0))).toBe(false);
  });

  it("formats zero-padded local minute keys", () => {
    expect(formatMinuteKey(new Date(2026, 0, 5, 4, 7))).toBe("2026-01-05T04:07");
    expect(formatMinuteKey(new Date(2026, 11, 22, 16, 48))).toBe("2026-12-22T16:48");
  });
});

describe("backup-scheduler execution & timer lifecycle", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes missing/stale/corrupt snapshots in-place, skips up-to-date graphs, and isolates errors", async () => {
    const dir = makeTempGraphsDir();
    tempDirs.push(dir);

    // Pre-seed g_fresh with matching snapshot, g_stale with older seq, g_corrupt with bad JSON, g_badseq with non-numeric last_seq
    fs.mkdirSync(path.join(dir, "g_fresh"), { recursive: true });
    fs.writeFileSync(path.join(dir, "g_fresh", "snapshot.json"), JSON.stringify({ last_seq: 3 }));

    fs.mkdirSync(path.join(dir, "g_stale"), { recursive: true });
    fs.writeFileSync(path.join(dir, "g_stale", "snapshot.json"), JSON.stringify({ last_seq: 1 }));

    fs.mkdirSync(path.join(dir, "g_corrupt"), { recursive: true });
    fs.writeFileSync(path.join(dir, "g_corrupt", "snapshot.json"), "{not-json");

    fs.mkdirSync(path.join(dir, "g_badseq"), { recursive: true });
    fs.writeFileSync(path.join(dir, "g_badseq", "snapshot.json"), JSON.stringify({ last_seq: "oops" }));

    const store = makeMockStore(
      dir,
      {
        g_new: 2,
        g_fresh: 3,
        g_stale: 4,
        g_corrupt: 1,
        g_badseq: 1,
        g_err: 1,
        g_str_err: 1,
      },
      {
        failGraphs: {
          g_err: new Error("lock failed"),
          g_str_err: "string boom",
        },
      },
    );

    const fixedNow = new Date("2026-06-15T02:00:00.000Z");
    const summary = await runScheduledBackupPass(store, fixedNow);

    expect(summary.ran_at).toBe("2026-06-15T02:00:00.000Z");
    expect(summary.total).toBe(7);
    expect(summary.backed_up).toBe(4);
    expect(summary.up_to_date).toBe(1);
    expect(summary.errors).toBe(2);

    const byGraph = Object.fromEntries(summary.graphs.map((g) => [g.graph, g]));
    expect(byGraph.g_new).toEqual({ graph: "g_new", status: "backed_up", last_seq: 2 });
    expect(byGraph.g_fresh).toEqual({ graph: "g_fresh", status: "up_to_date", last_seq: 3 });
    expect(byGraph.g_stale).toEqual({ graph: "g_stale", status: "backed_up", last_seq: 4 });
    expect(byGraph.g_corrupt).toEqual({ graph: "g_corrupt", status: "backed_up", last_seq: 1 });
    expect(byGraph.g_badseq).toEqual({ graph: "g_badseq", status: "backed_up", last_seq: 1 });
    expect(byGraph.g_err).toEqual({ graph: "g_err", status: "error", error: "lock failed" });
    expect(byGraph.g_str_err).toEqual({ graph: "g_str_err", status: "error", error: "string boom" });

    // Verify snapshot.json was written cleanly in-place for g_new
    const written = JSON.parse(fs.readFileSync(path.join(dir, "g_new", "snapshot.json"), "utf8")) as {
      graph: string;
      last_seq: number;
    };
    expect(written.graph).toBe("g_new");
    expect(written.last_seq).toBe(2);

    // Running again immediately sees all non-error graphs as up_to_date
    const second = await runScheduledBackupPass(store);
    expect(second.backed_up).toBe(0);
    expect(second.up_to_date).toBe(5);
    expect(second.errors).toBe(2);
  });

  it("returns a no-op handle when disabled while still supporting runNow", async () => {
    const dir = makeTempGraphsDir();
    tempDirs.push(dir);
    const store = makeMockStore(dir, { demo: 1 });
    const logs: string[] = [];

    const handle = startBackupScheduler(
      store,
      { enabled: false, expression: null, schedule: null },
      { onLog: (m) => logs.push(m) },
    );
    expect(handle.getStatus()).toEqual({ enabled: false, cron: null, last_run: null });
    handle.stop();

    const run = await handle.runNow();
    expect(run.backed_up).toBe(1);
    expect(handle.getStatus().last_run?.backed_up).toBe(1);
    expect(logs[0]).toContain("backed_up=1");
  });

  it("fires once per matching cron minute, avoids overlapping runs, and handles top-level errors", async () => {
    vi.useFakeTimers();
    const dir = makeTempGraphsDir();
    tempDirs.push(dir);

    let currentNow = new Date(2026, 5, 15, 1, 59, 0);
    let releaseSync: (() => void) | null = null;
    let shouldFailList = false;
    const logs: string[] = [];

    const store = makeMockStore(
      dir,
      { demo: 1 },
      {
        listImpl: vi.fn(async () => {
          if (shouldFailList) {
            throw new Error("redis down");
          }
          return ["demo"];
        }),
        onSync: async () => {
          if (releaseSync) {
            await new Promise<void>((resolve) => {
              const prev = releaseSync;
              releaseSync = () => {
                prev?.();
                resolve();
              };
            });
          }
        },
      },
    );

    const config = resolveBackupScheduleConfig({ KG_BACKUP_CRON: "0 2 * * *" });
    const handle = startBackupScheduler(store, config, {
      tickMs: 1000,
      now: () => currentNow,
      onLog: (m) => logs.push(m),
    });

    expect(handle.getStatus()).toEqual({ enabled: true, cron: "0 2 * * *", last_run: null });

    // Non-matching minute -> does not run
    await vi.advanceTimersByTimeAsync(1000);
    expect(handle.getStatus().last_run).toBeNull();

    // Matching minute -> runs once, second tick in same minute is ignored
    currentNow = new Date(2026, 5, 15, 2, 0, 10);
    await vi.advanceTimersByTimeAsync(1000);
    expect(handle.getStatus().last_run?.backed_up).toBe(1);
    expect(logs).toHaveLength(1);

    currentNow = new Date(2026, 5, 15, 2, 0, 30);
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toHaveLength(1);

    // Next day matching minute with slow sync -> overlapping tick is skipped
    releaseSync = () => {};
    currentNow = new Date(2026, 5, 16, 2, 0, 0);
    await vi.advanceTimersByTimeAsync(1000);
    // Still running; advance to a different matching minute while in flight
    currentNow = new Date(2026, 5, 17, 2, 0, 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs).toHaveLength(1);
    releaseSync();
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }
    expect(logs).toHaveLength(2);
    expect(handle.getStatus().last_run?.up_to_date).toBe(1);

    // Top-level listGraphs failure logs error and recovers
    shouldFailList = true;
    currentNow = new Date(2026, 5, 18, 2, 0, 0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(logs[2]).toContain("Scheduled backup failed: redis down");

    // Stop prevents any further runs
    shouldFailList = false;
    handle.stop();
    currentNow = new Date(2026, 5, 19, 2, 0, 0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(logs).toHaveLength(3);
  });
});
