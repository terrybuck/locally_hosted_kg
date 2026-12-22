import fs from "node:fs";
import {
  exportCanonicalSnapshot,
  listGraphs,
  type GraphStore,
} from "@repo-graphs/core";

export const DEFAULT_BACKUP_CRON = "0 2 * * *";
const DEFAULT_TICK_MS = 15_000;
const DISABLED_VALUES = new Set(["off", "disabled", "none", "false"]);

export interface ParsedCronSchedule {
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export interface BackupScheduleConfig {
  enabled: boolean;
  expression: string | null;
  schedule: ParsedCronSchedule | null;
}

export interface GraphBackupRunItem {
  graph: string;
  status: "backed_up" | "up_to_date" | "error";
  last_seq?: number;
  error?: string;
}

export interface BackupRunSummary {
  ran_at: string;
  total: number;
  backed_up: number;
  up_to_date: number;
  errors: number;
  graphs: GraphBackupRunItem[];
}

export interface BackupSchedulerStatus {
  enabled: boolean;
  cron: string | null;
  last_run: BackupRunSummary | null;
}

export interface BackupSchedulerHandle {
  stop: () => void;
  getStatus: () => BackupSchedulerStatus;
  runNow: () => Promise<BackupRunSummary>;
}

export interface BackupSchedulerOptions {
  tickMs?: number;
  now?: () => Date;
  onLog?: (message: string) => void;
}

function parseIntStrict(raw: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron number '${raw}'`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw new Error(`Cron value ${value} out of range [${min}, ${max}]`);
  }
  return value;
}

function parseRangeBounds(rangeStr: string, min: number, max: number): [number, number] {
  if (rangeStr === "*") {
    return [min, max];
  }
  const parts = rangeStr.split("-");
  if (parts.length === 1) {
    const n = parseIntStrict(parts[0], min, max);
    return [n, n];
  }
  if (parts.length === 2) {
    const start = parseIntStrict(parts[0], min, max);
    const end = parseIntStrict(parts[1], min, max);
    if (start > end) {
      throw new Error(`Invalid cron range '${rangeStr}': start > end`);
    }
    return [start, end];
  }
  throw new Error(`Invalid cron range '${rangeStr}'`);
}

function addCronSegment(
  target: Set<number>,
  segment: string,
  min: number,
  max: number,
  wrapSevenToZero: boolean,
): void {
  const slashParts = segment.split("/");
  if (slashParts.length > 2) {
    throw new Error(`Invalid cron segment '${segment}'`);
  }
  const step = slashParts.length === 2 ? parseIntStrict(slashParts[1], 1, max) : 1;
  const [start, end] = parseRangeBounds(slashParts[0], min, max);
  for (let v = start; v <= end; v += step) {
    target.add(wrapSevenToZero && v === 7 ? 0 : v);
  }
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  wrapSevenToZero = false,
): Set<number> {
  const values = new Set<number>();
  for (const segment of field.split(",")) {
    addCronSegment(values, segment, min, max, wrapSevenToZero);
  }
  return values;
}

export function parseCronExpression(raw: string): ParsedCronSchedule {
  const expression = raw.trim();
  const fields = expression.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression '${raw}': expected 5 fields`);
  }
  const [minF, hourF, domF, monthF, dowF] = fields;
  return {
    expression,
    minutes: parseCronField(minF, 0, 59),
    hours: parseCronField(hourF, 0, 23),
    daysOfMonth: parseCronField(domF, 1, 31),
    months: parseCronField(monthF, 1, 12),
    daysOfWeek: parseCronField(dowF, 0, 7, true),
    domWildcard: domF === "*",
    dowWildcard: dowF === "*",
  };
}

export function resolveBackupScheduleConfig(
  env: Record<string, string | undefined>,
): BackupScheduleConfig {
  const raw = env.KG_BACKUP_CRON?.trim();
  if (raw && DISABLED_VALUES.has(raw.toLowerCase())) {
    return { enabled: false, expression: null, schedule: null };
  }
  const expression = raw && raw.length > 0 ? raw : DEFAULT_BACKUP_CRON;
  const schedule = parseCronExpression(expression);
  return { enabled: true, expression: schedule.expression, schedule };
}

function matchesDay(schedule: ParsedCronSchedule, date: Date): boolean {
  const domMatch = schedule.daysOfMonth.has(date.getDate());
  const dowMatch = schedule.daysOfWeek.has(date.getDay());
  if (!schedule.domWildcard && !schedule.dowWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

export function matchesCron(schedule: ParsedCronSchedule, date: Date): boolean {
  return (
    schedule.minutes.has(date.getMinutes()) &&
    schedule.hours.has(date.getHours()) &&
    schedule.months.has(date.getMonth() + 1) &&
    matchesDay(schedule, date)
  );
}

export function formatMinuteKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d}T${hh}:${mm}`;
}

function readSnapshotSeq(snapshotPath: string): number | null {
  if (!fs.existsSync(snapshotPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(snapshotPath, "utf8")) as { last_seq?: unknown };
    return typeof parsed.last_seq === "number" ? parsed.last_seq : null;
  } catch {
    return null;
  }
}

async function backupSingleGraph(store: GraphStore, graph: string): Promise<GraphBackupRunItem> {
  try {
    return await store.withGraphLock(graph, async () => {
      await store.ensureGraphSyncedUnlocked(graph);
      const logSeq = store.eventLog.getLastSeq(graph);
      const snapSeq = readSnapshotSeq(store.eventLog.snapshotPath(graph));
      if (snapSeq !== null && snapSeq === logSeq) {
        return { graph, status: "up_to_date", last_seq: logSeq };
      }
      const snapshot = await exportCanonicalSnapshot(store, graph);
      store.eventLog.writeSnapshot(graph, snapshot);
      return { graph, status: "backed_up", last_seq: snapshot.last_seq };
    });
  } catch (err) {
    return {
      graph,
      status: "error",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function summarizeRun(ranAt: string, items: GraphBackupRunItem[]): BackupRunSummary {
  let backedUp = 0;
  let upToDate = 0;
  let errors = 0;
  for (const item of items) {
    if (item.status === "backed_up") backedUp++;
    else if (item.status === "up_to_date") upToDate++;
    else errors++;
  }
  return {
    ran_at: ranAt,
    total: items.length,
    backed_up: backedUp,
    up_to_date: upToDate,
    errors,
    graphs: items,
  };
}

export async function runScheduledBackupPass(
  store: GraphStore,
  now: Date = new Date(),
): Promise<BackupRunSummary> {
  const summaries = await listGraphs(store);
  const items: GraphBackupRunItem[] = [];
  for (const entry of summaries) {
    items.push(await backupSingleGraph(store, entry.graph));
  }
  return summarizeRun(now.toISOString(), items);
}

export function startBackupScheduler(
  store: GraphStore,
  config: BackupScheduleConfig,
  opts?: BackupSchedulerOptions,
): BackupSchedulerHandle {
  let lastRun: BackupRunSummary | null = null;
  let lastMinuteKey = "";
  let running = false;
  const nowFn = opts?.now ?? (() => new Date());

  const runNow = async (): Promise<BackupRunSummary> => {
    const summary = await runScheduledBackupPass(store, nowFn());
    lastRun = summary;
    opts?.onLog?.(
      `[kg-mcp] Scheduled backup complete: total=${summary.total} backed_up=${summary.backed_up} up_to_date=${summary.up_to_date} errors=${summary.errors}`,
    );
    return summary;
  };

  if (!config.enabled || !config.schedule) {
    return {
      stop: () => {},
      getStatus: () => ({ enabled: false, cron: null, last_run: lastRun }),
      runNow,
    };
  }

  const schedule = config.schedule;
  const tick = async () => {
    const current = nowFn();
    const key = formatMinuteKey(current);
    if (running || key === lastMinuteKey || !matchesCron(schedule, current)) {
      return;
    }
    lastMinuteKey = key;
    running = true;
    try {
      await runNow();
    } catch (err) {
      opts?.onLog?.(`[kg-mcp] Scheduled backup failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, opts?.tickMs ?? DEFAULT_TICK_MS);
  timer.unref();

  return {
    stop: () => clearInterval(timer),
    getStatus: () => ({ enabled: true, cron: config.expression, last_run: lastRun }),
    runNow,
  };
}
