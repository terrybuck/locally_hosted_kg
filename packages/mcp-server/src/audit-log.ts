import fs from "node:fs";
import path from "node:path";
import type http from "node:http";

export type AuditAuthOutcome = "ok" | "unauthorized" | "unauth_health" | "auth_disabled";

export interface McpRequestSummary {
  mcp_method?: string;
  mcp_tool?: string;
  mcp_actor?: string;
  mcp_query_preview?: string;
}

export interface HttpAuditEvent extends McpRequestSummary {
  ts: string;
  via_tunnel: boolean;
  client_ip: string;
  cf_country?: string;
  cf_ray?: string;
  user_agent?: string;
  method: string;
  pathname: string;
  auth: AuditAuthOutcome;
  status: number;
  req_bytes: number;
  res_bytes: number;
  duration_ms: number;
}

export interface AuditSink {
  record(event: HttpAuditEvent): void;
}

export interface AuditSinkOptions {
  logPath?: string;
  onEvent?: (event: HttpAuditEvent) => void;
  onError?: (err: unknown) => void;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

export function sanitizeField(value: string | undefined, maxLen: number): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}...` : cleaned;
}

/** Drops undefined fields so they stay absent from the audit record. */
export function omitUndefined<T extends object>(fields: T): T {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
}

export interface AuditRequestMeta {
  via_tunnel: boolean;
  client_ip: string;
  cf_country?: string;
  cf_ray?: string;
  user_agent?: string;
}

export function extractAuditRequestMeta(req: http.IncomingMessage): AuditRequestMeta {
  const cfIp = sanitizeField(firstHeader(req.headers["cf-connecting-ip"]), 64);
  const cfRay = sanitizeField(firstHeader(req.headers["cf-ray"]), 64);
  const cfCountry = sanitizeField(firstHeader(req.headers["cf-ipcountry"]), 16);
  const userAgent = sanitizeField(firstHeader(req.headers["user-agent"]), 160);
  const remoteIp = sanitizeField(req.socket?.remoteAddress, 64) ?? "unknown";
  return omitUndefined<AuditRequestMeta>({
    via_tunnel: Boolean(cfIp || cfRay),
    client_ip: cfIp ?? remoteIp,
    cf_country: cfCountry,
    cf_ray: cfRay,
    user_agent: userAgent,
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function readStringField(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!obj) return undefined;
  const val = obj[key];
  return typeof val === "string" ? val : undefined;
}

function extractToolCall(params: Record<string, unknown> | undefined): McpRequestSummary {
  const args = asRecord(params?.arguments);
  const tool = sanitizeField(readStringField(params, "name"), 64);
  const query = tool === "cypher_read" ? readStringField(args, "query") : undefined;
  return {
    mcp_tool: tool,
    mcp_actor: sanitizeField(readStringField(args, "actor"), 80),
    mcp_query_preview: sanitizeField(query, 200),
  };
}

export function extractMcpSummary(body: unknown): McpRequestSummary {
  const root = asRecord(body);
  const method = sanitizeField(readStringField(root, "method"), 64);
  if (!method) return {};
  if (method !== "tools/call") return { mcp_method: method };
  return omitUndefined({ mcp_method: method, ...extractToolCall(asRecord(root?.params)) });
}

function chunkByteLength(chunk: unknown, encoding?: BufferEncoding): number {
  if (chunk instanceof Uint8Array) return chunk.byteLength;
  if (typeof chunk === "string") return Buffer.byteLength(chunk, encoding);
  return 0;
}

export function trackResponseBytes(res: http.ServerResponse): () => number {
  let bytes = 0;
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);

  res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : undefined;
    bytes += chunkByteLength(chunk, enc);
    return origWrite(chunk as Uint8Array, encoding as BufferEncoding, cb as () => void);
  }) as typeof res.write;

  res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
    const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : undefined;
    bytes += chunkByteLength(chunk, enc);
    return origEnd(chunk as Uint8Array, encoding as BufferEncoding, cb as () => void);
  }) as typeof res.end;

  return () => bytes;
}

export function createAuditSink(options: AuditSinkOptions): AuditSink {
  const logPath = options.logPath?.trim() || undefined;
  let dirReady = false;
  let writeChain = Promise.resolve();

  const appendLine = (line: string): void => {
    if (!logPath) return;
    writeChain = writeChain
      .then(async () => {
        if (!dirReady) {
          await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
          dirReady = true;
        }
        await fs.promises.appendFile(logPath, `${line}\n`, "utf8");
      })
      .catch((err: unknown) => {
        options.onError?.(err);
      });
  };

  return {
    record(event: HttpAuditEvent): void {
      if (logPath) {
        appendLine(JSON.stringify(event));
      }
      options.onEvent?.(event);
    },
  };
}
