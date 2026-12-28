import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GraphEventSchema, GraphNameSchema, type GraphEvent, type GraphKind } from "./schema.js";

export interface CanonicalSnapshot {
  graph: string;
  kind?: GraphKind;
  last_seq: number;
  generated_at: string;
  counts: {
    nodes: number;
    edges: number;
  };
  nodes: Array<{
    id: string;
    label: string;
    props: Record<string, unknown>;
  }>;
  edges: Array<{
    src: string;
    type: string;
    dst: string;
    props: Record<string, unknown>;
  }>;
}

export interface LockTimingOptions {
  staleLockMs?: number;
  lockTimeoutMs?: number;
  pollIntervalMs?: number;
}

const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 25;
const TAIL_CHUNK_BYTES = 65536;

function tryCreateLockFile(lockFile: string, token: string): boolean {
  try {
    const fd = fs.openSync(lockFile, "wx");
    try {
      fs.writeSync(fd, token, undefined, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

function tryReclaimStaleLock(lockFile: string, staleLockMs: number): boolean {
  try {
    const stat = fs.statSync(lockFile);
    if (Date.now() - stat.mtimeMs > staleLockMs) {
      fs.unlinkSync(lockFile);
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function releaseFileLock(lockFile: string, token: string): void {
  try {
    const current = fs.readFileSync(lockFile, "utf8");
    if (current === token) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // Already removed
  }
}

function parseEventLine(line: string, lineNumber: number, filePath: string): GraphEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath} at line ${lineNumber}: ${(err as Error).message}`, {
      cause: err,
    });
  }
  const event = GraphEventSchema.parse(parsed);
  if (event.seq !== lineNumber) {
    throw new Error(
      `Event sequence gap in ${filePath} at line ${lineNumber}: expected seq ${lineNumber}, got ${event.seq}`,
    );
  }
  return event;
}

function readTailChunk(filePath: string, fileSize: number): string {
  const chunkSize = Math.min(fileSize, TAIL_CHUNK_BYTES);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(chunkSize);
    fs.readSync(fd, buf, 0, chunkSize, fileSize - chunkSize);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function isPositiveInt(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val > 0;
}

function parseLastSeqFromTail(tail: string): number | null {
  const lines = tail.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return 0;
  try {
    const last = JSON.parse(lines[lines.length - 1]) as { seq?: unknown };
    return isPositiveInt(last.seq) ? last.seq : null;
  } catch {
    return null;
  }
}

export class EventLogStore {
  readonly graphsDir: string;
  private readonly staleLockMs: number;
  private readonly lockTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(graphsDir: string, timing?: LockTimingOptions) {
    this.graphsDir = path.resolve(graphsDir);
    this.staleLockMs = timing?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    this.lockTimeoutMs = timing?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.pollIntervalMs = timing?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  graphDir(graph: string): string {
    GraphNameSchema.parse(graph);
    return path.join(this.graphsDir, graph);
  }

  eventsPath(graph: string): string {
    return path.join(this.graphDir(graph), "events.jsonl");
  }

  snapshotPath(graph: string): string {
    return path.join(this.graphDir(graph), "snapshot.json");
  }

  lockPath(graph: string): string {
    return path.join(this.graphDir(graph), ".lock");
  }

  private async acquireFileLock(graph: string, lockFile: string, token: string): Promise<void> {
    const deadline = Date.now() + this.lockTimeoutMs;
    while (!tryCreateLockFile(lockFile, token)) {
      if (tryReclaimStaleLock(lockFile, this.staleLockMs)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for cross-process graph lock on '${graph}' (${lockFile})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
    }
  }

  /**
   * Cross-process atomic file lock (O_CREAT | O_EXCL) so host CLI commands and the
   * Dockerized kg-mcp container never race on events.jsonl sequence numbers.
   */
  async withFileLock<T>(graph: string, fn: () => Promise<T>): Promise<T> {
    const dir = this.graphDir(graph);
    fs.mkdirSync(dir, { recursive: true });
    const lockFile = this.lockPath(graph);
    const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString("hex")}`;

    await this.acquireFileLock(graph, lockFile, token);
    try {
      return await fn();
    } finally {
      releaseFileLock(lockFile, token);
    }
  }

  listGraphDirs(): string[] {
    if (!fs.existsSync(this.graphsDir)) {
      return [];
    }
    return fs
      .readdirSync(this.graphsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && GraphNameSchema.safeParse(d.name).success)
      .map((d) => d.name)
      .sort();
  }

  readEvents(graph: string): GraphEvent[] {
    const filePath = this.eventsPath(graph);
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    return lines.map((line, i) => parseEventLine(line, i + 1, filePath));
  }

  /**
   * Fast O(1)-ish tail read for last sequence number without Zod-parsing the entire log.
   */
  getLastSeq(graph: string): number {
    const filePath = this.eventsPath(graph);
    if (!fs.existsSync(filePath)) {
      return 0;
    }
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return 0;

    const tail = readTailChunk(filePath, stat.size);
    const tailSeq = parseLastSeqFromTail(tail);
    if (tailSeq !== null) {
      return tailSeq;
    }
    const events = this.readEvents(graph);
    return events.length === 0 ? 0 : events[events.length - 1].seq;
  }

  appendEvent(event: GraphEvent): void {
    GraphEventSchema.parse(event);
    const dir = this.graphDir(event.graph);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = this.eventsPath(event.graph);
    const line = JSON.stringify(event) + "\n";
    const fd = fs.openSync(filePath, "a");
    try {
      fs.writeSync(fd, line, undefined, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  readRawEvents(graph: string): string {
    const filePath = this.eventsPath(graph);
    if (!fs.existsSync(filePath)) {
      return "";
    }
    return fs.readFileSync(filePath, "utf8");
  }

  replaceEvents(graph: string, rawJsonl: string): void {
    const dir = this.graphDir(graph);
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(this.eventsPath(graph), rawJsonl);
  }

  removeEvents(graph: string): void {
    fs.rmSync(this.eventsPath(graph), { force: true });
  }

  clearGraphFiles(graph: string): void {
    fs.rmSync(this.eventsPath(graph), { force: true });
    fs.rmSync(this.snapshotPath(graph), { force: true });
  }

  writeSnapshot(graph: string, snapshot: CanonicalSnapshot): string {
    const dir = this.graphDir(graph);
    fs.mkdirSync(dir, { recursive: true });
    const target = this.snapshotPath(graph);
    const sorted = canonicalizeSnapshot(snapshot);
    atomicWriteFileSync(target, JSON.stringify(sorted, null, 2) + "\n");
    return target;
  }
}

function atomicWriteFileSync(target: string, content: string): void {
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  const tmp = `${target}.tmp.${suffix}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, content, undefined, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

function sortObjectKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      out[key] = sortKeysDeep(v);
    }
  }
  return out;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    return sortObjectKeys(value as Record<string, unknown>);
  }
  return value;
}

function compareNodes(a: CanonicalSnapshot["nodes"][number], b: CanonicalSnapshot["nodes"][number]): number {
  return a.id.localeCompare(b.id) || a.label.localeCompare(b.label);
}

function compareEdges(a: CanonicalSnapshot["edges"][number], b: CanonicalSnapshot["edges"][number]): number {
  return (
    a.src.localeCompare(b.src) ||
    a.type.localeCompare(b.type) ||
    a.dst.localeCompare(b.dst)
  );
}

export function canonicalizeSnapshot(snapshot: CanonicalSnapshot): CanonicalSnapshot {
  const nodes = [...snapshot.nodes]
    .map((n) => ({
      id: n.id,
      label: n.label,
      props: sortKeysDeep(n.props) as Record<string, unknown>,
    }))
    .sort(compareNodes);

  const edges = [...snapshot.edges]
    .map((e) => ({
      src: e.src,
      type: e.type,
      dst: e.dst,
      props: sortKeysDeep(e.props) as Record<string, unknown>,
    }))
    .sort(compareEdges);

  return {
    graph: snapshot.graph,
    ...(snapshot.kind ? { kind: snapshot.kind } : {}),
    last_seq: snapshot.last_seq,
    generated_at: snapshot.generated_at,
    counts: {
      nodes: nodes.length,
      edges: edges.length,
    },
    nodes,
    edges,
  };
}
