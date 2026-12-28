import { FalkorDB, type Graph } from "falkordb";
import type { QueryParams } from "falkordb/dist/src/types/query-options.js";
import { EventLogStore } from "./events.js";
import { ACYCLIC_EDGES, GuardrailError, assertNotSelfLoop } from "./guardrails.js";
import {
  ActorSchema,
  DEFAULT_GRAPH_KIND,
  GraphKindSchema,
  GraphNameSchema,
  NodeLabelSchema,
  RationaleSchema,
  type EdgeType,
  type GraphEvent,
  type GraphEventOp,
  type GraphKind,
  type NodeLabel,
} from "./schema.js";
import { applyEventPayload } from "./store-appliers.js";
import {
  assertRestoreAllowed,
  classifyEventLogRelation,
  parseIncomingEventsJsonl,
  type ClearGraphResult,
  type RestoreGraphOptions,
  type RestoreGraphResult,
} from "./store-restore.js";
import type { NodeInfo, StoreValidationContext } from "./store-types.js";
import { validateEventPayload } from "./store-validators.js";

export interface StoreConfig {
  falkorUrl: string;
  graphsDir: string;
}

export interface GraphMutationEvent {
  type: "op" | "restored" | "cleared";
  graph: string;
  seq: number;
  ts: string;
  op?: GraphEventOp;
  actor?: string;
  id?: string;
}

export type GraphMutationListener = (event: GraphMutationEvent) => void;

export function parseFalkorUrl(urlStr: string): { host: string; port: number; password?: string } {
  const normalized = urlStr.replace(/^falkor(s?):\/\//, "redis$1://");
  const u = new URL(normalized);
  return {
    host: u.hostname || "127.0.0.1",
    port: u.port ? Number(u.port) : 6379,
    password: u.password || undefined,
  };
}

export class GraphStore {
  readonly db: FalkorDB;
  readonly eventLog: EventLogStore;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly listeners = new Set<GraphMutationListener>();

  private constructor(db: FalkorDB, eventLog: EventLogStore) {
    this.db = db;
    this.eventLog = eventLog;
  }

  static async connect(config: StoreConfig): Promise<GraphStore> {
    const { host, port, password } = parseFalkorUrl(config.falkorUrl);
    const db = await FalkorDB.connect({
      socket: { host, port },
      ...(password ? { password } : {}),
    });
    return new GraphStore(db, new EventLogStore(config.graphsDir));
  }

  onMutation(listener: GraphMutationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitMutation(event: GraphMutationEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must never fail graph mutations.
      }
    }
  }

  async close(): Promise<void> {
    this.listeners.clear();
    await this.db.close();
  }

  async ping(): Promise<boolean> {
    try {
      await this.db.list();
      return true;
    } catch {
      return false;
    }
  }

  selectGraph(graph: string): Graph {
    GraphNameSchema.parse(graph);
    return this.db.selectGraph(graph);
  }

  /**
   * Serializes mutations both within this process (Promise chain mutex) AND across
   * host CLI + Docker containers (O_EXCL advisory file lock inside graphs/<graph>/.lock).
   */
  async withGraphLock<T>(graph: string, fn: () => Promise<T>): Promise<T> {
    GraphNameSchema.parse(graph);
    const prev = this.locks.get(graph) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.locks.set(graph, chained);
    await prev;
    try {
      return await this.eventLog.withFileLock(graph, fn);
    } finally {
      release();
      if (this.locks.get(graph) === chained) {
        this.locks.delete(graph);
      }
    }
  }

  async queryRows(
    graph: string,
    cypher: string,
    params?: QueryParams,
    readOnly = false,
  ): Promise<Array<Record<string, unknown>>> {
    const g = this.selectGraph(graph);
    const opts = params ? { params } : undefined;
    const reply = readOnly
      ? await g.roQuery<Record<string, unknown>>(cypher, opts)
      : await g.query<Record<string, unknown>>(cypher, opts);
    return (reply.data ?? []) as Array<Record<string, unknown>>;
  }

  async getDbLastSeq(graph: string): Promise<number> {
    try {
      const rows = await this.queryRows(
        graph,
        "MATCH (m:_Meta {id: '_meta'}) RETURN m.last_seq AS last_seq",
        undefined,
        true,
      );
      const val = rows[0]?.last_seq;
      return typeof val === "number" ? val : 0;
    } catch {
      return 0;
    }
  }

  async getDbGraphKind(graph: string): Promise<GraphKind> {
    try {
      const rows = await this.queryRows(
        graph,
        "MATCH (m:_Meta {id: '_meta'}) RETURN m.kind AS kind",
        undefined,
        true,
      );
      const parsed = GraphKindSchema.safeParse(rows[0]?.kind);
      return parsed.success ? parsed.data : DEFAULT_GRAPH_KIND;
    } catch {
      return DEFAULT_GRAPH_KIND;
    }
  }

  async ensureGraphSyncedUnlocked(graph: string): Promise<{ replayed: boolean; last_seq: number }> {
    const logSeq = this.eventLog.getLastSeq(graph);
    const dbSeq = await this.getDbLastSeq(graph);
    if (logSeq > 0 && dbSeq !== logSeq) {
      await this.replayUnlocked(graph);
      return { replayed: true, last_seq: logSeq };
    }
    return { replayed: false, last_seq: dbSeq };
  }

  private async syncSingleGraph(
    graph: string,
  ): Promise<{ graph: string; replayed: boolean; last_seq: number; error?: string }> {
    try {
      return await this.withGraphLock(graph, async () => {
        const res = await this.ensureGraphSyncedUnlocked(graph);
        return { graph, ...res };
      });
    } catch (err) {
      return {
        graph,
        replayed: false,
        last_seq: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async syncAllOnStartup(): Promise<
    Array<{ graph: string; replayed: boolean; last_seq: number; error?: string }>
  > {
    const graphs = this.eventLog.listGraphDirs();
    const results: Array<{ graph: string; replayed: boolean; last_seq: number; error?: string }> = [];
    for (const graph of graphs) {
      results.push(await this.syncSingleGraph(graph));
    }
    return results;
  }

  private async replayUnlocked(graph: string): Promise<number> {
    const events = this.eventLog.readEvents(graph);
    const existing = await this.db.list();
    if (existing.includes(graph)) {
      await this.selectGraph(graph).delete();
    }
    if (events.length === 0) {
      return 0;
    }
    await this.ensureIndexes(graph);
    for (const event of events) {
      await applyEventPayload(this, graph, event);
    }
    return events.length;
  }

  private async rollbackRestoreUnlocked(
    graph: string,
    hadExisting: boolean,
    previousRaw: string,
  ): Promise<void> {
    if (hadExisting) {
      this.eventLog.replaceEvents(graph, previousRaw);
    } else {
      this.eventLog.removeEvents(graph);
    }
    try {
      await this.replayUnlocked(graph);
    } catch {
      // Best-effort DB recovery; original error will be rethrown to caller.
    }
  }

  async replayGraph(graph: string): Promise<{ graph: string; events_applied: number }> {
    return this.withGraphLock(graph, async () => {
      const count = await this.replayUnlocked(graph);
      return { graph, events_applied: count };
    });
  }

  async restoreGraphFromLog(
    graph: string,
    rawJsonl: string,
    opts?: RestoreGraphOptions,
  ): Promise<RestoreGraphResult> {
    const force = Boolean(opts?.force);
    const { events: incoming, normalizedJsonl } = parseIncomingEventsJsonl(rawJsonl, graph);
    return this.withGraphLock(graph, async () => {
      const existing = this.eventLog.readEvents(graph);
      const relation = classifyEventLogRelation(existing, incoming);
      if (relation === "in_sync") {
        const dbSeq = await this.getDbLastSeq(graph);
        if (existing.length > 0 && dbSeq !== existing.length) {
          const applied = await this.replayUnlocked(graph);
          this.emitMutation({ type: "restored", graph, seq: incoming.length, ts: new Date().toISOString() });
          return {
            status: "restored",
            graph,
            previous_seq: dbSeq,
            last_seq: incoming.length,
            events_applied: applied,
            forced: false,
          };
        }
        return {
          status: "in_sync",
          graph,
          previous_seq: existing.length,
          last_seq: incoming.length,
          events_applied: 0,
          forced: false,
        };
      }
      assertRestoreAllowed(graph, relation, existing, incoming, opts);
      const hadExisting = existing.length > 0;
      const previousRaw = hadExisting ? this.eventLog.readRawEvents(graph) : "";
      this.eventLog.replaceEvents(graph, normalizedJsonl);
      try {
        const applied = await this.replayUnlocked(graph);
        this.emitMutation({ type: "restored", graph, seq: incoming.length, ts: new Date().toISOString() });
        return {
          status: "restored",
          graph,
          previous_seq: existing.length,
          last_seq: incoming.length,
          events_applied: applied,
          forced: force,
        };
      } catch (err) {
        await this.rollbackRestoreUnlocked(graph, hadExisting, previousRaw);
        throw err;
      }
    });
  }

  async clearGraph(graph: string): Promise<ClearGraphResult> {
    GraphNameSchema.parse(graph);
    return this.withGraphLock(graph, async () => {
      const previousSeq = this.eventLog.getLastSeq(graph);
      const existing = await this.db.list();
      if (existing.includes(graph)) {
        await this.selectGraph(graph).delete();
      }
      this.eventLog.clearGraphFiles(graph);
      this.emitMutation({ type: "cleared", graph, seq: 0, ts: new Date().toISOString() });
      return { status: "cleared", graph, previous_seq: previousSeq };
    });
  }

  async ensureIndexes(graph: string): Promise<void> {
    const g = this.selectGraph(graph);
    const labels: NodeLabel[] = ["Phase", "Decision", "Constraint", "Action", "Artifact", "Finding"];
    for (const label of labels) {
      try {
        await g.query(`CREATE INDEX FOR (n:${label}) ON (n.id)`);
      } catch {
        // Index already exists
      }
    }
  }

  async getNodeInfo(graph: string, id: string): Promise<NodeInfo | null> {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = await this.queryRows(
        graph,
        "MATCH (n {id: $id}) WHERE NOT n:_Meta RETURN labels(n) AS labels, properties(n) AS props LIMIT 1",
        { id },
        true,
      );
    } catch {
      return null;
    }
    if (rows.length === 0) return null;
    const labels = rows[0].labels as string[];
    const primary = labels.find((l) => NodeLabelSchema.safeParse(l).success);
    if (!primary) return null;
    return {
      id,
      label: primary as NodeLabel,
      props: (rows[0].props ?? {}) as Record<string, unknown>,
    };
  }

  private async assertNoCycle(
    graph: string,
    src: string,
    dst: string,
    relation: EdgeType,
  ): Promise<void> {
    assertNotSelfLoop(src, dst, relation);
    if (!ACYCLIC_EDGES.has(relation)) {
      return;
    }
    const cnt = await this.countReversePaths(graph, src, dst, relation);
    if (cnt > 0) {
      throw new GuardrailError(
        "CYCLE_DETECTED",
        `Adding ${src} -[${relation}]-> ${dst} would introduce a cycle`,
      );
    }
  }

  private async countReversePaths(
    graph: string,
    src: string,
    dst: string,
    relation: EdgeType,
  ): Promise<number> {
    try {
      const rows = await this.queryRows(
        graph,
        `MATCH p = (d {id: $dst})-[:${relation}*1..]->(s {id: $src}) RETURN count(p) AS cnt`,
        { src, dst },
        true,
      );
      return Number(rows[0]?.cnt ?? 0);
    } catch {
      return 0;
    }
  }

  private async ensureSyncedBeforeCommit(graph: string): Promise<number> {
    const lastSeq = this.eventLog.getLastSeq(graph);
    const dbSeq = await this.getDbLastSeq(graph);
    if (lastSeq > 0 && dbSeq !== lastSeq) {
      await this.replayUnlocked(graph);
    } else if (lastSeq === 0) {
      await this.ensureIndexes(graph);
    }
    return lastSeq;
  }

  private async applyWithReplayRecovery(graph: string, event: GraphEvent): Promise<void> {
    try {
      await applyEventPayload(this, graph, event);
    } catch (err) {
      try {
        await this.replayUnlocked(graph);
      } catch {
        throw err;
      }
    }
  }

  private validationContext(): StoreValidationContext {
    return {
      queryRows: this.queryRows.bind(this),
      getNodeInfo: this.getNodeInfo.bind(this),
      assertNoCycle: this.assertNoCycle.bind(this),
    };
  }

  async commitOp(
    graph: string,
    actor: string,
    rationale: string,
    op: GraphEventOp,
    rawPayload: Record<string, unknown>,
  ): Promise<GraphEvent> {
    GraphNameSchema.parse(graph);
    const validActor = ActorSchema.parse(actor);
    const validRationale = RationaleSchema.parse(rationale);

    return this.withGraphLock(graph, async () => {
      const lastSeq = await this.ensureSyncedBeforeCommit(graph);
      const normalizedPayload = await validateEventPayload(
        this.validationContext(),
        graph,
        op,
        rawPayload,
      );

      const event: GraphEvent = {
        seq: lastSeq + 1,
        ts: new Date().toISOString(),
        graph,
        actor: validActor,
        op,
        rationale: validRationale,
        payload: normalizedPayload,
      };

      await this.queryRows(graph, "RETURN 1 AS ok", undefined, true);
      this.eventLog.appendEvent(event);
      await this.applyWithReplayRecovery(graph, event);
      const nodeId = typeof event.payload.id === "string" ? event.payload.id : undefined;
      this.emitMutation({
        type: "op",
        graph,
        seq: event.seq,
        ts: event.ts,
        op: event.op,
        actor: event.actor,
        ...(nodeId ? { id: nodeId } : {}),
      });
      return event;
    });
  }
}
