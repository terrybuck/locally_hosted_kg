import { EventEmitter } from "node:events";
import type http from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { GraphMutationEvent, GraphMutationListener } from "@repo-graphs/core";
import { SseHub, formatSseFrame, parseEventsGraphFilter } from "./sse.js";

function createFakeReqRes() {
  const reqEmitter = new EventEmitter();
  const reqSetTimeout = vi.fn();
  const req = Object.assign(reqEmitter, {
    setTimeout: reqSetTimeout,
  }) as unknown as http.IncomingMessage;

  const chunks: string[] = [];
  const resEmitter = new EventEmitter();
  const resSetTimeout = vi.fn();
  const writeHead = vi.fn();
  const write = vi.fn((chunk: string) => {
    chunks.push(chunk);
    return true;
  });
  const state = { writableEnded: false, destroyed: false };
  const end = vi.fn(() => {
    state.writableEnded = true;
    resEmitter.emit("close");
  });
  Object.assign(resEmitter, { setTimeout: resSetTimeout, writeHead, write, end });
  Object.defineProperties(resEmitter, {
    writableEnded: {
      get: () => state.writableEnded,
      set: (v: boolean) => {
        state.writableEnded = v;
      },
      enumerable: true,
    },
    destroyed: {
      get: () => state.destroyed,
      set: (v: boolean) => {
        state.destroyed = v;
      },
      enumerable: true,
    },
  });
  const res = resEmitter as unknown as http.ServerResponse;

  return { req, res, reqEmitter, chunks, reqSetTimeout, resSetTimeout, writeHead, write, end, state };
}

describe("mcp-server SSE hub", () => {
  it("parses optional graph query filters and rejects invalid graph names", () => {
    expect(parseEventsGraphFilter(undefined)).toEqual({ ok: true });
    expect(parseEventsGraphFilter("/events")).toEqual({ ok: true });
    expect(parseEventsGraphFilter("/events?graph=repo_graphs")).toEqual({
      ok: true,
      graph: "repo_graphs",
    });
    expect(parseEventsGraphFilter("/events?graph=bad%20name!")).toEqual({
      ok: false,
      message: "Invalid graph filter: bad name!",
    });
  });

  it("formats SSE frames with optional event id", () => {
    expect(formatSseFrame("connected", { ok: true })).toBe(
      'event: connected\ndata: {"ok":true}\n\n',
    );
    expect(formatSseFrame("mutation", { seq: 3 }, "demo:3")).toBe(
      'id: demo:3\nevent: mutation\ndata: {"seq":3}\n\n',
    );
  });

  it("streams connected frame, filters mutations by graph, sends heartbeats, and cleans up on close", () => {
    let listener: GraphMutationListener | undefined;
    const unsubscribe = vi.fn();
    const fakeStore = {
      onMutation: vi.fn((fn: GraphMutationListener) => {
        listener = fn;
        return unsubscribe;
      }),
    };

    const hub = new SseHub(fakeStore, 60_000);
    const allClient = createFakeReqRes();
    const filteredClient = createFakeReqRes();

    hub.handleRequest(allClient.req, allClient.res);
    hub.handleRequest(filteredClient.req, filteredClient.res, "alpha");

    expect(hub.clientCount).toBe(2);
    expect(allClient.writeHead).toHaveBeenCalledWith(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    expect(allClient.reqSetTimeout).toHaveBeenCalledWith(0);
    expect(allClient.resSetTimeout).toHaveBeenCalledWith(0);
    expect(allClient.chunks[0]).toContain("event: connected\n");
    expect(filteredClient.chunks[0]).toContain('"graph":"alpha"');

    const evBeta: GraphMutationEvent = {
      type: "op",
      graph: "beta",
      seq: 5,
      ts: "2026-12-28T18:00:00.000Z",
      op: "update_action_status",
      actor: "agent:test",
      id: "act:1",
    };
    listener?.(evBeta);

    expect(allClient.chunks).toHaveLength(2);
    expect(allClient.chunks[1]).toContain("id: beta:5\nevent: mutation\n");
    expect(filteredClient.chunks).toHaveLength(1);

    const evAlpha: GraphMutationEvent = {
      type: "restored",
      graph: "alpha",
      seq: 2,
      ts: "2026-12-28T18:00:01.000Z",
    };
    listener?.(evAlpha);
    expect(filteredClient.chunks).toHaveLength(2);
    expect(filteredClient.chunks[1]).toContain("id: alpha:2\nevent: mutation\n");

    hub.sendHeartbeats();
    expect(allClient.chunks.at(-1)).toBe(": keepalive\n\n");
    expect(filteredClient.chunks.at(-1)).toBe(": keepalive\n\n");

    allClient.reqEmitter.emit("close");
    expect(hub.clientCount).toBe(1);

    hub.close();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(filteredClient.end).toHaveBeenCalledOnce();
    expect(hub.clientCount).toBe(0);
  });

  it("drops broken or already-ended clients without throwing", () => {
    const fakeStore = { onMutation: vi.fn(() => vi.fn()) };
    const hub = new SseHub(fakeStore, 60_000);
    const broken = createFakeReqRes();
    const ended = createFakeReqRes();

    hub.handleRequest(broken.req, broken.res);
    hub.handleRequest(ended.req, ended.res);
    expect(hub.clientCount).toBe(2);

    broken.write.mockImplementation(() => {
      throw new Error("socket closed");
    });
    ended.state.writableEnded = true;

    hub.sendHeartbeats();
    expect(hub.clientCount).toBe(0);
    hub.close();
  });
});
