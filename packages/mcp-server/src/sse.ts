import type http from "node:http";
import { GraphNameSchema, type GraphMutationEvent, type GraphStore } from "@repo-graphs/core";

export interface SseClient {
  res: http.ServerResponse;
  graph?: string;
}

export type EventsFilterResult =
  | { ok: true; graph?: string }
  | { ok: false; message: string };

export function parseEventsGraphFilter(rawUrl: string | undefined): EventsFilterResult {
  const url = new URL(rawUrl ?? "/events", "http://127.0.0.1");
  const raw = url.searchParams.get("graph");
  if (!raw) return { ok: true };
  const parsed = GraphNameSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, message: `Invalid graph filter: ${raw}` };
  }
  return { ok: true, graph: parsed.data };
}

export function formatSseFrame(eventName: string, data: unknown, id?: string): string {
  const lines: string[] = [];
  if (id) lines.push(`id: ${id}`);
  lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join("\n")}\n\n`;
}

export class SseHub {
  private readonly clients = new Set<SseClient>();
  private readonly unsubscribe: () => void;
  private readonly heartbeatTimer: ReturnType<typeof setInterval>;

  constructor(store: Pick<GraphStore, "onMutation">, heartbeatMs = 20_000) {
    this.unsubscribe = store.onMutation((event) => this.broadcast(event));
    this.heartbeatTimer = setInterval(() => this.sendHeartbeats(), heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  get clientCount(): number {
    return this.clients.size;
  }

  handleRequest(req: http.IncomingMessage, res: http.ServerResponse, graph?: string): void {
    req.setTimeout?.(0);
    res.setTimeout?.(0);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const client: SseClient = { res, ...(graph ? { graph } : {}) };
    this.clients.add(client);

    const remove = () => {
      this.clients.delete(client);
    };
    req.on("close", remove);
    res.on("close", remove);

    this.safeWrite(client, formatSseFrame("connected", { ts: new Date().toISOString(), ...(graph ? { graph } : {}) }));
  }

  broadcast(event: GraphMutationEvent): void {
    const frame = formatSseFrame("mutation", event, `${event.graph}:${event.seq}`);
    for (const client of this.clients) {
      if (client.graph && client.graph !== event.graph) continue;
      this.safeWrite(client, frame);
    }
  }

  sendHeartbeats(): void {
    for (const client of this.clients) {
      this.safeWrite(client, ": keepalive\n\n");
    }
  }

  private safeWrite(client: SseClient, chunk: string): void {
    if (client.res.writableEnded || client.res.destroyed) {
      this.clients.delete(client);
      return;
    }
    try {
      client.res.write(chunk);
    } catch {
      this.clients.delete(client);
    }
  }

  close(): void {
    clearInterval(this.heartbeatTimer);
    this.unsubscribe();
    for (const client of this.clients) {
      if (!client.res.writableEnded) {
        client.res.end();
      }
    }
    this.clients.clear();
  }
}
