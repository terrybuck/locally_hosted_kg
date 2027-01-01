import http from "node:http";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { GraphStore, listGraphs } from "@repo-graphs/core";
import {
  checkAdminAuth,
  checkHttpAuth,
  getAuthRotationStatus,
  isAuthorizedRequest,
  parseRequestPathname,
  resolveAuthConfig,
  type AuthConfig,
} from "./auth.js";
import {
  createAuditSink,
  extractAuditRequestMeta,
  extractMcpSummary,
  trackResponseBytes,
  type AuditAuthOutcome,
  type AuditSink,
  type McpRequestSummary,
} from "./audit-log.js";
import { createTunnelWatchdog, resolveWatchdogConfig } from "./tunnel-watchdog.js";
import { createKgMcpServer } from "./tools.js";
import { loadCliBundle } from "./cli-bundle.js";
import {
  classifySyncError,
  exportGraphBackup,
  parseGraphSyncRoute,
  restoreGraphFromRequest,
} from "./graph-sync.js";
import {
  approveDecisionFromRequest,
  classifyApprovalError,
  parseDecisionApprovalRoute,
  type DecisionApprovalRoute,
} from "./decision-approval.js";
import {
  resolveBackupScheduleConfig,
  startBackupScheduler,
  type BackupSchedulerStatus,
} from "./backup-scheduler.js";
import { SseHub, parseEventsGraphFilter } from "./sse.js";

const PORT = Number(process.env.PORT ?? "8787");
const HOST = process.env.HOST ?? "127.0.0.1";
const FALKORDB_URL = process.env.FALKORDB_URL ?? "redis://127.0.0.1:6379";
const GRAPHS_DIR = process.env.GRAPHS_DIR ?? "./graphs";
const DEFAULT_GRAPH = process.env.DEFAULT_GRAPH ?? "repo_graphs";
const ENABLE_MCP_DECISION_APPROVAL = process.env.ENABLE_MCP_DECISION_APPROVAL === "true";
const MAX_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB (supports restoring large event logs)
const ENDPOINTS = [
  "/health",
  "/mcp",
  "/events",
  "/cli/version",
  "/cli/kg.mjs",
  "/graphs/:graph/backup",
  "/graphs/:graph/restore",
  "/graphs/:graph/decisions/:id/approve",
];

export interface HttpHandlerOptions {
  defaultGraph: string;
  enableDecisionApprovalTool: boolean;
  authConfig: AuthConfig;
  getBackupStatus?: () => BackupSchedulerStatus;
  sseHub?: SseHub;
  auditSink?: AuditSink;
}

interface RequestAuditState {
  pathname: string;
  auth: AuditAuthOutcome;
  reqBytes: number;
  mcpSummary: McpRequestSummary;
}

async function readJsonBody(
  req: http.IncomingMessage,
  onBytes?: (bytes: number) => void,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.length;
    onBytes?.(total);
    if (total > MAX_BODY_BYTES) {
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

async function handleHealth(
  store: GraphStore,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
  authorized: boolean,
): Promise<void> {
  try {
    const dbOk = await store.ping();
    const authRequired = Boolean(opts.authConfig.token);
    if (authRequired && !authorized) {
      sendJson(res, dbOk ? 200 : 503, {
        status: dbOk ? "ok" : "degraded",
        auth_required: true,
      });
      return;
    }
    const graphs = dbOk ? await listGraphs(store) : [];
    const cli = loadCliBundle();
    const backupSchedule = opts.getBackupStatus?.();
    sendJson(res, dbOk ? 200 : 503, {
      status: dbOk ? "ok" : "degraded",
      auth_required: authRequired,
      auth_rotation: getAuthRotationStatus(opts.authConfig),
      default_graph: opts.defaultGraph,
      graphs,
      ...(cli ? { cli_version: cli.version, cli_sha256: cli.sha256 } : {}),
      ...(backupSchedule ? { backup_schedule: backupSchedule } : {}),
    });
  } catch (err) {
    sendJson(res, 500, { status: "error", message: (err as Error).message });
  }
}

function handleCliVersion(res: http.ServerResponse): void {
  const cli = loadCliBundle();
  if (!cli) {
    sendJson(res, 404, { error: "CLI bundle not built on this server" });
    return;
  }
  sendJson(res, 200, {
    version: cli.version,
    sha256: cli.sha256,
    filename: cli.filename,
    size: cli.size,
  });
}

function handleCliDownload(res: http.ServerResponse): void {
  const cli = loadCliBundle();
  if (!cli) {
    sendJson(res, 404, { error: "CLI bundle not built on this server" });
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/javascript; charset=utf-8",
    "Content-Length": String(cli.size),
    "X-KG-CLI-Version": cli.version,
    "X-KG-CLI-SHA256": cli.sha256,
    "Cache-Control": "no-store",
  });
  res.end(cli.bytes);
}

async function handleGraphSyncRequest(
  store: GraphStore,
  graph: string,
  action: "backup" | "restore",
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
  audit: RequestAuditState,
): Promise<void> {
  try {
    if (action === "backup" && req.method === "GET") {
      sendJson(res, 200, await exportGraphBackup(store, graph));
      return;
    }
    if (action === "restore" && req.method === "POST") {
      const body = await readJsonBody(req, (bytes) => {
        audit.reqBytes = bytes;
      });
      sendJson(
        res,
        200,
        await restoreGraphFromRequest(store, graph, body, {
          allowForce: false,
          allowNewApprovals: opts.enableDecisionApprovalTool,
        }),
      );
      return;
    }
    sendJson(res, 405, {
      error: "METHOD_NOT_ALLOWED",
      message: `Unsupported method ${req.method} for /graphs/${graph}/${action}`,
    });
  } catch (err) {
    const classified = classifySyncError(err);
    sendJson(res, classified.status, classified.payload);
  }
}

async function handleMcpPost(
  store: GraphStore,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
  audit: RequestAuditState,
): Promise<void> {
  let body: unknown;
  try {
    body = await readJsonBody(req, (bytes) => {
      audit.reqBytes = bytes;
    });
  } catch (err) {
    const tooLarge = err instanceof Error && err.message === "BODY_TOO_LARGE";
    sendJson(res, tooLarge ? 413 : 400, {
      jsonrpc: "2.0",
      error: {
        code: -32700,
        message: tooLarge ? "Payload too large (max 8 MiB)" : "Parse error: invalid JSON body",
      },
      id: null,
    });
    return;
  }
  audit.mcpSummary = extractMcpSummary(body);

  const mcpServer = createKgMcpServer(store, {
    defaultGraph: opts.defaultGraph,
    enableDecisionApprovalTool: opts.enableDecisionApprovalTool,
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const cleanup = () => {
    transport.close().catch(() => {});
    mcpServer.close().catch(() => {});
  };
  res.on("close", cleanup);

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    console.error("[kg-mcp] Request error:", err);
    cleanup();
    if (!res.headersSent) {
      sendJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal MCP server error" },
        id: null,
      });
    }
  }
}

async function handleMcpRequest(
  store: GraphStore,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
  audit: RequestAuditState,
): Promise<void> {
  if (req.method === "POST") {
    await handleMcpPost(store, req, res, opts, audit);
    return;
  }
  if (req.method === "GET" || req.method === "DELETE") {
    sendJson(
      res,
      405,
      {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Stateless Streamable HTTP endpoint accepts POST only." },
        id: null,
      },
      { Allow: "POST" },
    );
    return;
  }
  sendJson(res, 404, { error: "Not found", endpoints: ENDPOINTS });
}

function handleEventsRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
): void {
  if (!opts.sseHub) {
    sendJson(res, 503, { error: "EVENTS_UNAVAILABLE", message: "Event stream is not enabled" });
    return;
  }
  const filter = parseEventsGraphFilter(req.url);
  if (!filter.ok) {
    sendJson(res, 400, { error: "INVALID_REQUEST", message: filter.message });
    return;
  }
  opts.sseHub.handleRequest(req, res, filter.graph);
}

async function dispatchProtectedRoute(
  store: GraphStore,
  pathname: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
  audit: RequestAuditState,
): Promise<void> {
  if (pathname === "/events" && req.method === "GET") {
    handleEventsRequest(req, res, opts);
    return;
  }
  if (pathname === "/cli/version" && req.method === "GET") {
    handleCliVersion(res);
    return;
  }
  if (pathname === "/cli/kg.mjs" && req.method === "GET") {
    handleCliDownload(res);
    return;
  }
  const syncRoute = parseGraphSyncRoute(pathname);
  if (syncRoute) {
    await handleGraphSyncRequest(store, syncRoute.graph, syncRoute.action, req, res, opts, audit);
    return;
  }
  if (pathname === "/mcp") {
    await handleMcpRequest(store, req, res, opts, audit);
    return;
  }
  sendJson(res, 404, { error: "Not found", endpoints: ENDPOINTS });
}

async function handleDecisionApprovalRequest(
  store: GraphStore,
  route: DecisionApprovalRoute,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
): Promise<void> {
  const auth = checkAdminAuth(req.headers, opts.authConfig);
  if (!auth.ok) {
    sendJson(res, auth.status, auth.payload, auth.headers);
    return;
  }
  if (req.method !== "POST") {
    sendJson(
      res,
      405,
      {
        error: "METHOD_NOT_ALLOWED",
        message: `Unsupported method ${req.method} for decision approval`,
      },
      { Allow: "POST" },
    );
    return;
  }
  try {
    const body = await readJsonBody(req);
    sendJson(res, 200, await approveDecisionFromRequest(store, route.graph, route.id, body));
  } catch (err) {
    const classified = classifyApprovalError(err);
    sendJson(res, classified.status, classified.payload);
  }
}

async function handleHttpRequest(
  store: GraphStore,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpHandlerOptions,
  audit: RequestAuditState,
): Promise<void> {
  const pathname = parseRequestPathname(req.url);
  if (!pathname) {
    sendJson(res, 400, { error: "BAD_REQUEST", message: "Invalid request URL" });
    return;
  }
  audit.pathname = pathname;
  const authRequired = Boolean(opts.authConfig.token);
  if (pathname === "/health" && req.method === "GET") {
    const authorized = isAuthorizedRequest(req.headers, opts.authConfig);
    audit.auth = !authRequired ? "auth_disabled" : authorized ? "ok" : "unauth_health";
    await handleHealth(store, res, opts, authorized);
    return;
  }
  const approvalRoute = parseDecisionApprovalRoute(pathname);
  if (approvalRoute) {
    await handleDecisionApprovalRequest(store, approvalRoute, req, res, opts);
    return;
  }
  const auth = checkHttpAuth(req.headers, opts.authConfig);
  if (!auth.ok) {
    audit.auth = "unauthorized";
    sendJson(res, auth.status, auth.payload, auth.headers);
    return;
  }
  audit.auth = authRequired ? "ok" : "auth_disabled";
  await dispatchProtectedRoute(store, pathname, req, res, opts, audit);
}

export function createHttpRequestHandler(
  store: GraphStore,
  opts: HttpHandlerOptions,
): http.RequestListener {
  return (req, res) => {
    const startMs = Date.now();
    const getResBytes = opts.auditSink ? trackResponseBytes(res) : undefined;
    const contentLength = Number(req.headers["content-length"] ?? "0");
    const audit: RequestAuditState = {
      pathname: req.url ?? "/",
      auth: opts.authConfig.token ? "unauthorized" : "auth_disabled",
      reqBytes: Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0,
      mcpSummary: {},
    };
    if (opts.auditSink && getResBytes) {
      const sink = opts.auditSink;
      const meta = extractAuditRequestMeta(req);
      res.on("finish", () => {
        sink.record({
          ts: new Date().toISOString(),
          ...meta,
          method: req.method ?? "UNKNOWN",
          pathname: audit.pathname,
          auth: audit.auth,
          status: res.statusCode,
          req_bytes: audit.reqBytes,
          res_bytes: getResBytes(),
          duration_ms: Date.now() - startMs,
          ...audit.mcpSummary,
        });
      });
    }
    handleHttpRequest(store, req, res, opts, audit).catch((err) => {
      console.error("[kg-mcp] Unhandled HTTP error:", err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "INTERNAL_ERROR", message: "Internal server error" });
      }
    });
  };
}

export async function startServer() {
  const authConfig = resolveAuthConfig(process.env);
  const backupConfig = resolveBackupScheduleConfig(process.env);
  const store = await GraphStore.connect({
    falkorUrl: FALKORDB_URL,
    graphsDir: GRAPHS_DIR,
  });

  const startupSync = await store.syncAllOnStartup();
  console.log("[kg-mcp] Startup graph sync:", JSON.stringify(startupSync));

  const backupScheduler = startBackupScheduler(store, backupConfig, {
    onLog: (msg) => console.log(msg),
  });
  const sseHub = new SseHub(store);
  const watchdogConfig = resolveWatchdogConfig(process.env);
  const watchdog = watchdogConfig
    ? createTunnelWatchdog(watchdogConfig, {
        onLog: (msg) => console.log(msg),
        onError: (msg, err) => console.error(msg, err),
        onAlert: (alert) => {
          console.warn(
            "[kg-watchdog] ALERT:",
            JSON.stringify({
              category: alert.assessment?.primary_category ?? "fast_path",
              severity: alert.assessment?.severity,
              fast_path: alert.fastPathSignals,
              requests: alert.summary.total_requests,
              unauthorized: alert.summary.unauthorized_count,
              res_bytes: alert.summary.total_res_bytes,
            }),
          );
        },
      })
    : undefined;
  watchdog?.start();

  const auditLogPath = process.env.KG_AUDIT_LOG_PATH?.trim() || undefined;
  const auditSink =
    auditLogPath || watchdog
      ? createAuditSink({
          logPath: auditLogPath,
          onEvent: (event) => {
            watchdog?.ingest(event);
          },
          onError: (err) => console.error("[kg-audit] Failed to write audit log:", err),
        })
      : undefined;

  const httpServer = http.createServer(
    createHttpRequestHandler(store, {
      defaultGraph: DEFAULT_GRAPH,
      enableDecisionApprovalTool: ENABLE_MCP_DECISION_APPROVAL,
      authConfig,
      getBackupStatus: () => backupScheduler.getStatus(),
      sseHub,
      ...(auditSink ? { auditSink } : {}),
    }),
  );

  httpServer.requestTimeout = 30_000;
  httpServer.headersTimeout = 10_000;

  await new Promise<void>((resolve) => {
    httpServer.listen(PORT, HOST, () => {
      const authMode = authConfig.token ? "bearer" : "disabled";
      const backupMode = backupConfig.enabled ? backupConfig.expression : "disabled";
      console.log(
        `[kg-mcp] Listening on http://${HOST}:${PORT}/mcp (default graph: ${DEFAULT_GRAPH}, auth: ${authMode}, backup cron: ${backupMode})`,
      );
      resolve();
    });
  });

  const shutdown = async () => {
    console.log("[kg-mcp] Shutting down...");
    sseHub.close();
    backupScheduler.stop();
    watchdog?.stop();
    httpServer.close();
    await store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return { httpServer, store, backupScheduler, sseHub };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((err) => {
    console.error("[kg-mcp] Fatal startup error:", err);
    process.exit(1);
  });
}
