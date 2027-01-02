import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type http from "node:http";
import { describe, expect, it } from "vitest";
import {
  createAuditSink,
  extractAuditRequestMeta,
  extractMcpSummary,
  sanitizeField,
  trackResponseBytes,
  type HttpAuditEvent,
} from "./audit-log.js";

describe("audit-log", () => {
  it("sanitizes control chars and truncates long fields", () => {
    expect(sanitizeField("  hello\r\n\tworld  ", 50)).toBe("hello world");
    expect(sanitizeField("abcdefghij", 5)).toBe("abcde...");
    expect(sanitizeField("   ", 10)).toBeUndefined();
  });

  it("extracts Cloudflare tunnel metadata without leaking auth headers", () => {
    const req = {
      headers: {
        "cf-connecting-ip": "203.0.113.42",
        "cf-ipcountry": "US",
        "cf-ray": "8abc1234-IAD",
        "user-agent": "curl/8.5\r\ninjected",
        authorization: "Bearer super-secret-token",
        "cf-access-client-secret": "cf-secret",
      },
      socket: { remoteAddress: "172.18.0.3" },
    } as unknown as http.IncomingMessage;

    const meta = extractAuditRequestMeta(req);
    expect(meta).toEqual({
      via_tunnel: true,
      client_ip: "203.0.113.42",
      cf_country: "US",
      cf_ray: "8abc1234-IAD",
      user_agent: "curl/8.5 injected",
    });
    expect(JSON.stringify(meta)).not.toContain("super-secret-token");
    expect(JSON.stringify(meta)).not.toContain("cf-secret");
  });

  it("marks local requests without CF headers as non-tunnel", () => {
    const req = {
      headers: {},
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as http.IncomingMessage;

    expect(extractAuditRequestMeta(req)).toEqual({
      via_tunnel: false,
      client_ip: "127.0.0.1",
    });
  });

  it("treats a cf-ray alone as tunnel traffic, reads the first header value, and survives a missing socket", () => {
    const req = { headers: { "cf-ray": ["ray-1", "ray-2"], "user-agent": "  " } } as unknown as http.IncomingMessage;
    const meta = extractAuditRequestMeta(req);
    expect(meta).toEqual({ via_tunnel: true, client_ip: "unknown", cf_ray: "ray-1" });
    expect(Object.keys(meta)).toEqual(["via_tunnel", "client_ip", "cf_ray"]);
  });

  it("omits tool call fields that are missing and previews only cypher_read queries", () => {
    expect(Object.keys(extractMcpSummary({ method: "tools/call" }))).toEqual(["mcp_method"]);
    expect(extractMcpSummary({ method: "tools/call", params: { name: "cypher_read" } })).toEqual({
      mcp_method: "tools/call",
      mcp_tool: "cypher_read",
    });
    expect(
      extractMcpSummary({ method: "tools/call", params: { name: "brief", arguments: { query: "secret" } } }),
    ).toEqual({ mcp_method: "tools/call", mcp_tool: "brief" });
    expect(extractMcpSummary({ method: "tools/list", params: { name: "brief" } })).toEqual({
      mcp_method: "tools/list",
    });
  });

  it("extracts MCP method, tool, actor, and cypher_read preview", () => {
    expect(extractMcpSummary(null)).toEqual({});
    expect(extractMcpSummary({ jsonrpc: "2.0", method: "tools/list" })).toEqual({
      mcp_method: "tools/list",
    });
    expect(
      extractMcpSummary({
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          name: "cypher_read",
          arguments: {
            actor: "agent:antigravity",
            query: "MATCH (n)\nRETURN n LIMIT 50",
          },
        },
      }),
    ).toEqual({
      mcp_method: "tools/call",
      mcp_tool: "cypher_read",
      mcp_actor: "agent:antigravity",
      mcp_query_preview: "MATCH (n) RETURN n LIMIT 50",
    });
  });

  it("tracks written and ended response bytes accurately", () => {
    const res = {
      write: () => true,
      end: () => res,
    } as unknown as http.ServerResponse;

    const getBytes = trackResponseBytes(res);
    res.write("hello ");
    res.write(Buffer.from("world"));
    res.end(new Uint8Array([33]));
    expect(getBytes()).toBe(12);
  });

  it("counts encoded strings by their decoded size and ignores empty or unknown chunks", () => {
    const res = { write: () => true, end: () => res } as unknown as http.ServerResponse;
    const getBytes = trackResponseBytes(res);
    res.write("6869", "hex");
    res.write("\u00e9");
    res.write(null);
    res.write(42 as unknown as string);
    res.end();
    expect(getBytes()).toBe(4);
  });

  it("writes JSONL audit events to disk and invokes onEvent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-audit-test-"));
    const logPath = path.join(tmpDir, "nested", "audit.jsonl");
    const received: HttpAuditEvent[] = [];

    const sink = createAuditSink({
      logPath,
      onEvent: (ev) => received.push(ev),
    });

    const event: HttpAuditEvent = {
      ts: "2026-12-09T00:00:00.000Z",
      via_tunnel: true,
      client_ip: "198.51.100.7",
      method: "POST",
      pathname: "/mcp",
      auth: "ok",
      status: 200,
      req_bytes: 120,
      res_bytes: 450,
      duration_ms: 14,
      mcp_method: "tools/call",
      mcp_tool: "brief",
    };

    sink.record(event);
    expect(received).toEqual([event]);

    // Wait briefly for async file append chain
    await new Promise((r) => setTimeout(r, 50));
    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual(event);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
