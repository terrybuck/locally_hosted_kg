import {
  KgCliError,
  type CliVersionInfo,
  type GraphBackupData,
  type GraphRestoreData,
  type HealthInfo,
  type McpToolInfo,
  type UrlSource,
} from "./types.js";

export interface AuthHeaderSource {
  urlSource?: UrlSource;
  token?: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

export interface ClientCallOpts {
  fetchImpl: typeof fetch;
  timeoutMs: number;
  headers?: Record<string, string>;
}

const AUTH_HINT =
  "Set KG_TOKEN (or pass --token) matching the server's KG_API_TOKEN, and KG_CF_ACCESS_CLIENT_ID / KG_CF_ACCESS_CLIENT_SECRET if Cloudflare Access is enabled.";
const RESTORE_GUARDRAIL_403_CODES = new Set([
  "FORCE_RESTORE_FORBIDDEN",
  "APPROVAL_RESTORE_FORBIDDEN",
]);

function assertSafeHeaderValue(name: string, value: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new KgCliError("VALIDATION_ERROR", `Invalid control characters in ${name}`, {
      exitCode: 2,
    });
  }
}

function applyCfAccessHeaders(
  headers: Record<string, string>,
  id?: string,
  secret?: string,
): void {
  if (!id && !secret) return;
  if (!id || !secret) {
    throw new KgCliError(
      "VALIDATION_ERROR",
      "Both KG_CF_ACCESS_CLIENT_ID and KG_CF_ACCESS_CLIENT_SECRET must be set together",
      { exitCode: 2 },
    );
  }
  assertSafeHeaderValue("KG_CF_ACCESS_CLIENT_ID", id);
  assertSafeHeaderValue("KG_CF_ACCESS_CLIENT_SECRET", secret);
  headers["CF-Access-Client-Id"] = id;
  headers["CF-Access-Client-Secret"] = secret;
}

export function buildAuthHeaders(auth: AuthHeaderSource): Record<string, string> {
  if (auth.urlSource === "workspace") return {};
  const headers: Record<string, string> = {};
  if (auth.token) {
    assertSafeHeaderValue("KG_TOKEN", auth.token);
    headers.Authorization = `Bearer ${auth.token}`;
  }
  applyCfAccessHeaders(headers, auth.cfAccessClientId, auth.cfAccessClientSecret);
  return headers;
}

export function isAuthError(err: unknown): boolean {
  return err instanceof KgCliError && err.code === "AUTH_ERROR";
}

interface JsonRpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface McpCallResult {
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
}

function createAbortController(timeoutMs: number): {
  signal: AbortSignal;
  clear: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function mergeRequestHeaders(
  authHeaders?: Record<string, string>,
  requestHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  if (!authHeaders || Object.keys(authHeaders).length === 0) return requestHeaders;
  return { ...authHeaders, ...requestHeaders };
}

type ClientRequestInit = Omit<RequestInit, "headers"> & {
  headers?: Record<string, string>;
};

async function fetchWithTimeout(
  url: string,
  init: ClientRequestInit,
  opts: ClientCallOpts,
): Promise<Response> {
  const { signal, clear } = createAbortController(opts.timeoutMs);
  const headers = mergeRequestHeaders(opts.headers, init.headers);
  try {
    return await opts.fetchImpl(url, {
      ...init,
      redirect: "manual",
      ...(headers ? { headers } : {}),
      signal,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new KgCliError("SERVER_UNREACHABLE", `Cannot reach KG server at ${url}: ${msg}`, {
      exitCode: 3,
      hint: "Start the KG service (docker compose up -d or Windows KG tray) or pass --url <http://host:port>.",
    });
  } finally {
    clear();
  }
}

function formatHttpDetail(text: string): string {
  return text.trim() ? `: ${text.slice(0, 200)}` : "";
}

function assertNotRedirect(res: Response): void {
  if (res.status < 300 || res.status >= 400) return;
  const loc = res.headers.get("location");
  const target = loc ? ` to ${loc}` : "";
  throw new KgCliError(
    "AUTH_ERROR",
    `KG server returned unexpected HTTP ${res.status} redirect${target} (possible Cloudflare Access login gate)`,
    { exitCode: 1, hint: AUTH_HINT },
  );
}

function assertAuthResponseOk(
  res: Response,
  text: string,
  allowJsonGuardrail403 = false,
): void {
  assertNotRedirect(res);
  if (res.status === 401 || (res.status === 403 && !allowJsonGuardrail403)) {
    throw new KgCliError(
      "AUTH_ERROR",
      `KG server authentication failed (HTTP ${res.status})${formatHttpDetail(text)}`,
      { exitCode: 1, hint: AUTH_HINT },
    );
  }
}

export function parseMcpHttpBody(text: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    const last = dataLines[dataLines.length - 1];
    if (!last) {
      throw new KgCliError("TOOL_ERROR", "Empty SSE response from KG server");
    }
    return JSON.parse(last) as JsonRpcResponse;
  }
  return JSON.parse(text) as JsonRpcResponse;
}

let nextRpcId = 1;

async function postMcpRpc(
  baseUrl: string,
  method: string,
  params: Record<string, unknown>,
  opts: ClientCallOpts,
): Promise<unknown> {
  const res = await fetchWithTimeout(
    `${baseUrl}/mcp`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextRpcId++, method, params }),
    },
    opts,
  );
  const text = await res.text();
  assertAuthResponseOk(res, text);
  if (!res.ok) {
    throw new KgCliError("TOOL_ERROR", `KG server HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const rpc = parseMcpHttpBody(text, res.headers.get("content-type") ?? "");
  if (rpc.error) {
    throw new KgCliError("TOOL_ERROR", rpc.error.message ?? "MCP JSON-RPC error");
  }
  return rpc.result;
}

export async function fetchHealth(baseUrl: string, opts: ClientCallOpts): Promise<HealthInfo> {
  const res = await fetchWithTimeout(`${baseUrl}/health`, { method: "GET" }, opts);
  const text = await res.text();
  assertAuthResponseOk(res, text);
  if (!res.ok) {
    throw new KgCliError("TOOL_ERROR", `Health check failed (HTTP ${res.status}): ${text}`);
  }
  return JSON.parse(text) as HealthInfo;
}

export async function fetchCliVersion(
  baseUrl: string,
  opts: ClientCallOpts,
): Promise<CliVersionInfo | undefined> {
  const res = await fetchWithTimeout(`${baseUrl}/cli/version`, { method: "GET" }, opts);
  if (res.status === 404) return undefined;
  if (!res.ok) {
    assertAuthResponseOk(res, await res.text());
    throw new KgCliError("UPDATE_ERROR", `CLI version check failed (HTTP ${res.status})`);
  }
  return (await res.json()) as CliVersionInfo;
}

export async function downloadCliBundle(
  baseUrl: string,
  opts: ClientCallOpts,
): Promise<{ bytes: Buffer; sha256?: string; version?: string }> {
  const res = await fetchWithTimeout(`${baseUrl}/cli/kg.mjs`, { method: "GET" }, opts);
  if (!res.ok) {
    assertAuthResponseOk(res, await res.text());
    throw new KgCliError("UPDATE_ERROR", `Failed to download CLI bundle (HTTP ${res.status})`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return {
    bytes,
    sha256: res.headers.get("x-kg-cli-sha256") ?? undefined,
    version: res.headers.get("x-kg-cli-version") ?? undefined,
  };
}

export async function fetchServerTools(
  baseUrl: string,
  opts: ClientCallOpts,
): Promise<McpToolInfo[]> {
  const result = (await postMcpRpc(baseUrl, "tools/list", {}, opts)) as {
    tools?: McpToolInfo[];
  };
  return result?.tools ?? [];
}

function parseToolTextPayload(rawText: string): unknown {
  try {
    return JSON.parse(rawText);
  } catch {
    return rawText;
  }
}

function extractErrorFields(payload: unknown): { code?: string; message: string } {
  if (typeof payload !== "object" || payload === null) {
    return { message: String(payload) };
  }
  const rec = payload as Record<string, unknown>;
  const code = typeof rec.error === "string" ? rec.error : undefined;
  const message = typeof rec.message === "string" ? rec.message : JSON.stringify(payload);
  return { code, message };
}

function throwToolFailure(toolName: string, payload: unknown): never {
  const { code, message } = extractErrorFields(payload);
  const isGuardrail = code !== undefined && code !== "INTERNAL_ERROR";
  throw new KgCliError(isGuardrail ? "GUARDRAIL_ERROR" : "TOOL_ERROR", message, {
    exitCode: 1,
    hint: `Inspect required fields with \`kg schema ${toolName}\`.`,
    details: code ? { server_code: code } : undefined,
  });
}

export async function fetchGraphBackup(
  baseUrl: string,
  graph: string,
  opts: ClientCallOpts,
): Promise<GraphBackupData> {
  const res = await fetchWithTimeout(
    `${baseUrl}/graphs/${encodeURIComponent(graph)}/backup`,
    { method: "GET" },
    opts,
  );
  const text = await res.text();
  assertAuthResponseOk(res, text);
  if (!res.ok) {
    throw new KgCliError("TOOL_ERROR", `Backup fetch failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  return JSON.parse(text) as GraphBackupData;
}

function throwRestore403Error(
  code: string | undefined,
  message: string,
  text: string,
  details?: Record<string, string>,
): never {
  if (code && RESTORE_GUARDRAIL_403_CODES.has(code)) {
    throw new KgCliError("GUARDRAIL_ERROR", message, {
      exitCode: 1,
      hint: "Force-restores and new ADR approvals require the human-only host CLI (`npm run restore -- <graph> <path> [--force]`).",
      details,
    });
  }
  throw new KgCliError(
    "AUTH_ERROR",
    `KG server authentication failed (HTTP 403)${formatHttpDetail(text)}`,
    { exitCode: 1, hint: AUTH_HINT },
  );
}

function throwRestoreHttpError(res: Response, text: string): never {
  assertAuthResponseOk(res, text, true);
  const { code, message } = extractErrorFields(parseToolTextPayload(text));
  const details = code ? { server_code: code } : undefined;
  if (res.status === 409) {
    throw new KgCliError("SYNC_CONFLICT", message, {
      exitCode: 1,
      hint: "Run `kg backup` to pull newer server events, or use the human-only host CLI (`npm run restore -- <graph> <path> --force`) to overwrite server state.",
      details,
    });
  }
  if (res.status === 403) {
    throwRestore403Error(code, message, text, details);
  }
  if (res.status === 400) {
    throw new KgCliError("GUARDRAIL_ERROR", message, {
      exitCode: 1,
      hint: "Verify your local .kg/events.jsonl or use the human-only host CLI (`npm run clear`) to intentionally clear a graph.",
      details,
    });
  }
  throw new KgCliError("TOOL_ERROR", `Restore failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
}

export async function postGraphRestore(
  baseUrl: string,
  graph: string,
  eventsJsonl: string,
  force: boolean,
  opts: ClientCallOpts,
): Promise<GraphRestoreData> {
  const res = await fetchWithTimeout(
    `${baseUrl}/graphs/${encodeURIComponent(graph)}/restore`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events_jsonl: eventsJsonl, force }),
    },
    opts,
  );
  const text = await res.text();
  if (!res.ok) {
    throwRestoreHttpError(res, text);
  }
  return JSON.parse(text) as GraphRestoreData;
}

export async function callServerTool(
  baseUrl: string,
  toolName: string,
  args: Record<string, unknown>,
  opts: ClientCallOpts,
): Promise<unknown> {
  const result = (await postMcpRpc(
    baseUrl,
    "tools/call",
    { name: toolName, arguments: args },
    opts,
  )) as McpCallResult;
  const rawText = result?.content?.[0]?.text ?? "null";
  const payload = parseToolTextPayload(rawText);
  if (result?.isError) {
    throwToolFailure(toolName, payload);
  }
  return payload;
}
