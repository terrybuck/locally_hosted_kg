import {
  KgCliError,
  type CliVersionInfo,
  type GraphBackupData,
  type GraphRestoreData,
  type HealthInfo,
  type McpToolInfo,
} from "./types.js";

export interface ClientCallOpts {
  fetchImpl: typeof fetch;
  timeoutMs: number;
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

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  opts: ClientCallOpts,
): Promise<Response> {
  const { signal, clear } = createAbortController(opts.timeoutMs);
  try {
    return await opts.fetchImpl(url, { ...init, signal });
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
  if (!res.ok) {
    throw new KgCliError("TOOL_ERROR", `Backup fetch failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  return JSON.parse(text) as GraphBackupData;
}

function throwRestoreHttpError(status: number, text: string): never {
  const { code, message } = extractErrorFields(parseToolTextPayload(text));
  const details = code ? { server_code: code } : undefined;
  if (status === 409) {
    throw new KgCliError("SYNC_CONFLICT", message, {
      exitCode: 1,
      hint: "Run `kg backup` to pull newer server events, or use the human-only host CLI (`npm run restore -- <graph> <path> --force`) to overwrite server state.",
      details,
    });
  }
  if (status === 403 || status === 400) {
    const hint =
      status === 403
        ? "Force-restores and new ADR approvals require the human-only host CLI (`npm run restore -- <graph> <path> [--force]`)."
        : "Verify your local .kg/events.jsonl or use the human-only host CLI (`npm run clear`) to intentionally clear a graph.";
    throw new KgCliError("GUARDRAIL_ERROR", message, { exitCode: 1, hint, details });
  }
  throw new KgCliError("TOOL_ERROR", `Restore failed (HTTP ${status}): ${text.slice(0, 200)}`);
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
    throwRestoreHttpError(res.status, text);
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
