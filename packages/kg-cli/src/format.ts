import { KgCliError, type OutputFormat } from "./types.js";

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function pickFromRecord(rec: Record<string, unknown>, fields: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    if (key in rec) out[key] = rec[key];
  }
  return out;
}

export function projectFields(data: unknown, fields?: string[]): unknown {
  if (!fields || fields.length === 0) return data;
  if (Array.isArray(data)) {
    return data.map((item) => (isRecord(item) ? pickFromRecord(item, fields) : item));
  }
  if (isRecord(data)) {
    return pickFromRecord(data, fields);
  }
  return data;
}

function formatUnlocksSuffix(count: unknown): string {
  return typeof count === "number" && count > 0 ? ` (unlocks ${count})` : "";
}

function formatPriorityTag(priority: unknown): string {
  return priority ? `[${String(priority)}] ` : "";
}

function formatActionBullet(item: unknown): string {
  if (!isRecord(item)) return `- ${String(item)}`;
  const id = String(item.id ?? "?");
  const title = String(item.title ?? item.name ?? "");
  return `- ${id} ${formatPriorityTag(item.priority)}${title}${formatUnlocksSuffix(item.unlocks_count)}`.trimEnd();
}

function formatSectionList(label: string, items: unknown): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  return [`${label} (${items.length}):`, ...items.map(formatActionBullet)];
}

function summarizeFrontier(data: Record<string, unknown>): string {
  const lines = [
    ...formatSectionList("IN PROGRESS", data.in_progress),
    ...formatSectionList("READY", data.ready),
    ...formatSectionList("BLOCKED", data.blocked),
    ...formatSectionList("CONTAINERS", data.containers),
  ];
  return lines.length > 0 ? lines.join("\n") : "Frontier is empty.";
}

function formatGraphKind(entry: Record<string, unknown>): string {
  return entry.kind ? `  kind=${String(entry.kind)}` : "";
}

function formatGraphEventCount(entry: Record<string, unknown>): string {
  return String(entry.event_count ?? entry.log_events ?? "?");
}

function formatGraphLine(entry: unknown): string {
  if (!isRecord(entry)) return String(entry);
  const name = String(entry.graph ?? entry.name);
  return `${name}${formatGraphKind(entry)}  events=${formatGraphEventCount(entry)}  synced=${String(entry.in_sync ?? "?")}`;
}

function summarizeGraphs(data: Record<string, unknown>): string {
  const graphs = Array.isArray(data.graphs) ? data.graphs : [];
  return graphs.length === 0 ? "No graphs found." : graphs.map(formatGraphLine).join("\n");
}

function readTitle(rec: Record<string, unknown>): string {
  return String(rec.title ?? rec.name ?? "");
}

function formatSearchNodeLine(node: unknown): string {
  if (!isRecord(node)) return String(node);
  const label = String(node.label ?? node.kind ?? "Node");
  const status = node.status ? ` (${String(node.status)})` : "";
  return `${String(node.id)} [${label}]${status} ${readTitle(node)}`.trimEnd();
}

function summarizeSearch(data: Record<string, unknown>): string {
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  return nodes.length === 0 ? "No matching nodes." : nodes.map(formatSearchNodeLine).join("\n");
}

function summarizeDecisions(data: Record<string, unknown>): string {
  const lines = [
    ...formatSectionList("PROPOSED DECISIONS", data.proposed_decisions),
    ...formatSectionList("PROPOSED SUPERSESSIONS", data.proposed_supersedes),
  ];
  return lines.length > 0 ? lines.join("\n") : "No pending decisions.";
}

function isScalar(val: unknown): boolean {
  return typeof val === "number" || typeof val === "string" || typeof val === "boolean";
}

function summarizeAudit(data: Record<string, unknown>): string {
  const summary = isRecord(data.summary) ? data.summary : data;
  const entries = Object.entries(summary)
    .filter(([, v]) => isScalar(v))
    .map(([k, v]) => `${k}=${String(v)}`);
  return entries.length > 0 ? entries.join("  ") : JSON.stringify(data);
}

function formatBriefHeader(data: Record<string, unknown>): string | undefined {
  if (!isRecord(data.health)) return undefined;
  const graphName = String(data.graph ?? data.health.default_graph ?? "");
  return `KG ${String(data.health.status ?? "unknown")}  graph=${graphName}`;
}

function summarizeBrief(data: Record<string, unknown>): string {
  const parts: string[] = [];
  const header = formatBriefHeader(data);
  if (header) parts.push(header);
  if (isRecord(data.frontier)) parts.push(summarizeFrontier(data.frontier));
  if (isRecord(data.pending_decisions)) parts.push(summarizeDecisions(data.pending_decisions));
  if (isRecord(data.audit)) parts.push(`AUDIT: ${summarizeAudit(data.audit)}`);
  return parts.join("\n\n");
}

function summarizeRoadmap(data: Record<string, unknown>): string {
  const lines = [
    ...formatSectionList("ROADMAP (PRIORITY ORDER)", data.placed),
    ...formatSectionList("UNPLACED BACKLOG", data.unplaced),
  ];
  return lines.length > 0 ? lines.join("\n") : "Roadmap is empty.";
}

const SUMMARY_FORMATTERS: Record<string, (data: Record<string, unknown>) => string> = {
  get_frontier: summarizeFrontier,
  get_roadmap: summarizeRoadmap,
  list_graphs: summarizeGraphs,
  search_nodes: summarizeSearch,
  get_pending_decisions: summarizeDecisions,
  audit_graph: summarizeAudit,
  brief: summarizeBrief,
};

export function formatOutput(data: unknown, format: OutputFormat, toolOrCmd?: string): string {
  if (format === "compact") return JSON.stringify(data);
  if (format === "json") return JSON.stringify(data, null, 2);
  if (toolOrCmd && toolOrCmd in SUMMARY_FORMATTERS && isRecord(data)) {
    return SUMMARY_FORMATTERS[toolOrCmd](data);
  }
  return JSON.stringify(data, null, 2);
}

function toKgCliError(err: unknown): KgCliError {
  if (err instanceof KgCliError) return err;
  return new KgCliError("TOOL_ERROR", err instanceof Error ? err.message : String(err));
}

function buildErrorJson(cliErr: KgCliError): string {
  const payload: Record<string, unknown> = { error: cliErr.code, message: cliErr.message };
  if (cliErr.hint) payload.hint = cliErr.hint;
  if (cliErr.details !== undefined) payload.details = cliErr.details;
  return JSON.stringify(payload);
}

export function formatError(err: unknown, isTty: boolean): { text: string; exitCode: number } {
  const cliErr = toKgCliError(err);
  if (!isTty) {
    return { text: buildErrorJson(cliErr), exitCode: cliErr.exitCode };
  }
  const hintLine = cliErr.hint ? `\nHint: ${cliErr.hint}` : "";
  return {
    text: `[kg:${cliErr.code}] ${cliErr.message}${hintLine}`,
    exitCode: cliErr.exitCode,
  };
}
