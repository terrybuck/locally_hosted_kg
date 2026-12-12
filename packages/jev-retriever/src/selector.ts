export interface NodeIndexItem {
  id: string;
  label: string;
  title: string;
  status: string;
  kind?: string;
  priority?: string;
  summary: string;
}

export interface NodeIndexPayload {
  graph: string;
  last_seq: number;
  count: number;
  items: NodeIndexItem[];
}

export interface SelectionOutput {
  node_ids: string[];
  confidence: "high" | "medium" | "ambiguous";
  backend: string;
}

export interface RetrieveRequest {
  graph?: string;
  query: string;
  max_nodes?: number;
  recent?: string;
}

export interface RetrieveResponse {
  graph: string;
  mode: "jev_sidecar" | "deterministic_fallback";
  backend: string;
  confidence: "high" | "medium" | "ambiguous";
  node_ids: string[];
  hydrated: Record<string, unknown>;
  reason?: string;
}

export interface RetrieverConfig {
  kgUrl: string;
  kgToken?: string;
  defaultGraph: string;
  backend: "typesafe-jev" | "gemini" | "openai-compatible" | "none";
  backendUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs: number;
}

export type FetchLike = typeof fetch;

export function buildNeutralOptionMap(items: NodeIndexItem[]): {
  optionToId: Map<string, string>;
  lines: string[];
} {
  const optionToId = new Map<string, string>();
  const lines: string[] = [];
  items.forEach((item, idx) => {
    const optKey = `opt_${idx}`;
    optionToId.set(optKey, item.id);
    const meta = [item.label, item.status, item.priority].filter(Boolean).join(",");
    lines.push(`${optKey} [${meta}] ${item.title}${item.summary ? ` — ${item.summary}` : ""}`);
  });
  return { optionToId, lines };
}

export function resolveSelectedIds(
  rawSelected: string[],
  optionToId: Map<string, string>,
  maxNodes: number,
): string[] {
  const validIds = new Set(optionToId.values());
  const out: string[] = [];
  for (const token of rawSelected) {
    const mapped = optionToId.get(token) ?? (validIds.has(token) ? token : undefined);
    if (mapped && !out.includes(mapped)) out.push(mapped);
    if (out.length >= maxNodes) break;
  }
  return out;
}

export async function callMcpTool(
  config: Pick<RetrieverConfig, "kgUrl" | "kgToken" | "timeoutMs">,
  name: string,
  args: Record<string, unknown>,
  fetchFn: FetchLike = fetch,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (config.kgToken) headers.Authorization = `Bearer ${config.kgToken}`;
  const res = await fetchFn(`${config.kgUrl.replace(/\/+$/, "")}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!res.ok) throw new Error(`kg-mcp HTTP ${res.status}`);
  const text = await res.text();
  const jsonLine = text.startsWith("data:")
    ? text
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .pop() ?? "{}"
    : text;
  const rpc = JSON.parse(jsonLine) as {
    error?: { message?: string };
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  if (rpc.error) throw new Error(rpc.error.message ?? "MCP error");
  const contentText = rpc.result?.content?.[0]?.text ?? "{}";
  const parsed = JSON.parse(contentText) as Record<string, unknown>;
  if (rpc.result?.isError) throw new Error(String(parsed.message ?? "MCP tool error"));
  return parsed;
}

function parseSelectorJson(raw: string): { selected?: string[]; confidence?: string } {
  const cleaned = raw.trim().replace(/^```json\s*/i, "").replace(/```$/, "").trim();
  return JSON.parse(cleaned) as { selected?: string[]; confidence?: string };
}

export async function selectWithBackend(
  config: RetrieverConfig,
  query: string,
  recent: string | undefined,
  items: NodeIndexItem[],
  maxNodes: number,
  fetchFn: FetchLike = fetch,
): Promise<SelectionOutput> {
  if (config.backend === "none" || !config.backendUrl) {
    return { node_ids: [], confidence: "ambiguous", backend: "none" };
  }
  const { optionToId, lines } = buildNeutralOptionMap(items);
  const prompt = [
    `Select up to ${maxNodes} relevant neutral option IDs (opt_N) for the query.`,
    `Return ONLY JSON: {"selected":["opt_0"],"confidence":"high"|"medium"|"ambiguous"}.`,
    `Query: ${query}`,
    ...(recent ? [`Recent context: ${recent}`] : []),
    "Options:",
    ...lines,
  ].join("\n");

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  const body =
    config.backend === "typesafe-jev"
      ? {
          query,
          options: lines.map((line, i) => ({ id: `opt_${i}`, description: line })),
          max_choices: maxNodes,
        }
      : {
          model: config.model ?? "gemini-3.5-flash-lite",
          messages: [{ role: "user", content: prompt }],
          temperature: 0,
        };

  const res = await fetchFn(config.backendUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!res.ok) throw new Error(`Fast-tier backend HTTP ${res.status}`);
  const payload = (await res.json()) as Record<string, unknown>;

  let selectedRaw: string[] = [];
  let confRaw = "medium";
  if (Array.isArray(payload.selected)) {
    selectedRaw = payload.selected.map(String);
    confRaw = typeof payload.confidence === "string" ? payload.confidence : "medium";
  } else if (Array.isArray(payload.choices)) {
    const first = payload.choices[0] as { message?: { content?: string } } | undefined;
    const parsed = parseSelectorJson(first?.message?.content ?? "{}");
    selectedRaw = Array.isArray(parsed.selected) ? parsed.selected.map(String) : [];
    confRaw = parsed.confidence ?? "medium";
  }

  const confidence: "high" | "medium" | "ambiguous" =
    confRaw === "high" || confRaw === "medium" ? confRaw : "ambiguous";
  return {
    node_ids: resolveSelectedIds(selectedRaw, optionToId, maxNodes),
    confidence,
    backend: config.backend,
  };
}

export class JevRetrieverService {
  private readonly indexCache = new Map<string, NodeIndexPayload>();

  constructor(
    private readonly config: RetrieverConfig,
    private readonly fetchFn: FetchLike = fetch,
  ) {}

  private async getCachedIndex(graph: string): Promise<NodeIndexPayload> {
    const fresh = (await callMcpTool(this.config, "get_node_index", { graph }, this.fetchFn)) as unknown as NodeIndexPayload;
    const cached = this.indexCache.get(graph);
    if (cached && cached.last_seq === fresh.last_seq) return cached;
    this.indexCache.set(graph, fresh);
    return fresh;
  }

  private async deterministicFallback(
    graph: string,
    query: string,
    maxNodes: number,
    reason: string,
  ): Promise<RetrieveResponse> {
    const [search, frontier] = await Promise.all([
      callMcpTool(this.config, "search_nodes", { graph, query, limit: maxNodes }, this.fetchFn),
      callMcpTool(this.config, "get_frontier", { graph, limit: Math.min(maxNodes, 10) }, this.fetchFn),
    ]);
    const searchNodes = Array.isArray(search.nodes) ? (search.nodes as Array<{ id?: string }>) : [];
    const nodeIds = searchNodes.map((n) => n.id).filter((id): id is string => typeof id === "string");
    const hydrated = await callMcpTool(
      this.config,
      "hydrate_nodes",
      { graph, node_ids: nodeIds, include_pinned: true, include_safety_edges: true },
      this.fetchFn,
    );
    return {
      graph,
      mode: "deterministic_fallback",
      backend: this.config.backend,
      confidence: "ambiguous",
      node_ids: nodeIds,
      hydrated: { ...hydrated, frontier },
      reason,
    };
  }

  async retrieve(req: RetrieveRequest): Promise<RetrieveResponse> {
    const graph = req.graph ?? this.config.defaultGraph;
    const maxNodes = Math.max(1, Math.min(req.max_nodes ?? 10, 50));
    if (this.config.backend === "none" || !this.config.backendUrl) {
      return this.deterministicFallback(graph, req.query, maxNodes, "fast-tier backend unconfigured");
    }
    try {
      const index = await this.getCachedIndex(graph);
      const selection = await selectWithBackend(
        this.config,
        req.query,
        req.recent,
        index.items,
        maxNodes,
        this.fetchFn,
      );
      if (selection.confidence === "ambiguous" || selection.node_ids.length === 0) {
        return this.deterministicFallback(graph, req.query, maxNodes, "fast-tier returned ambiguous selection");
      }
      const hydrated = await callMcpTool(
        this.config,
        "hydrate_nodes",
        { graph, node_ids: selection.node_ids, include_pinned: true, include_safety_edges: true },
        this.fetchFn,
      );
      return {
        graph,
        mode: "jev_sidecar",
        backend: selection.backend,
        confidence: selection.confidence,
        node_ids: selection.node_ids,
        hydrated,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return this.deterministicFallback(graph, req.query, maxNodes, msg);
    }
  }
}
