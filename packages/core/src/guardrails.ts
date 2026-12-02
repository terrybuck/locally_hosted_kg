import type { EdgeType, NodeLabel } from "./schema.js";

export class GuardrailError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "GuardrailError";
    this.code = code;
  }
}

const ALLOWED_EDGE_ENDPOINTS: Record<EdgeType, Array<[NodeLabel, NodeLabel]>> = {
  PART_OF: [
    ["Action", "Action"],
    ["Action", "Phase"],
    ["Artifact", "Artifact"],
  ],
  DEPENDS_ON: [
    ["Action", "Action"],
    ["Action", "Decision"],
  ],
  SUPERSEDES: [
    ["Decision", "Decision"],
    ["Action", "Action"],
  ],
  GOVERNED_BY: [
    ["Action", "Decision"],
    ["Action", "Constraint"],
  ],
  TOUCHES: [["Action", "Artifact"]],
  IMPLEMENTS: [
    ["Artifact", "Decision"],
    ["Action", "Decision"],
  ],
  DISCOVERED_IN: [
    ["Finding", "Action"],
    ["Finding", "Artifact"],
  ],
};

export const ACYCLIC_EDGES: ReadonlySet<EdgeType> = new Set([
  "DEPENDS_ON",
  "PART_OF",
  "SUPERSEDES",
]);

export function assertValidEdgeEndpoints(
  relation: EdgeType,
  srcLabel: NodeLabel,
  dstLabel: NodeLabel,
): void {
  const allowed = ALLOWED_EDGE_ENDPOINTS[relation];
  const ok = allowed.some(([s, d]) => s === srcLabel && d === dstLabel);
  if (!ok) {
    const allowedStr = allowed.map(([s, d]) => `${s}->${d}`).join(", ");
    throw new GuardrailError(
      "INVALID_EDGE_ENDPOINTS",
      `Edge ${relation} does not allow ${srcLabel}->${dstLabel}. Allowed: ${allowedStr}`,
    );
  }
}

export function assertNotSelfLoop(src: string, dst: string, relation: EdgeType): void {
  if (src === dst) {
    throw new GuardrailError(
      "SELF_LOOP_FORBIDDEN",
      `Edge ${relation} cannot connect node ${src} to itself`,
    );
  }
}

export function assertEvidenceForDone(status: string, evidence?: string): void {
  if (status === "done" && (!evidence || evidence.trim().length === 0)) {
    throw new GuardrailError(
      "EVIDENCE_REQUIRED",
      "Marking an Action as 'done' requires non-empty evidence (commit SHA, test command result, or artifact path)",
    );
  }
}

function scanLineComment(query: string, start: number): number {
  let i = start + 2;
  while (i < query.length && query[i] !== "\n") {
    i++;
  }
  return i;
}

function scanBlockComment(query: string, start: number): number {
  const closeIdx = query.indexOf("*/", start + 2);
  if (closeIdx === -1) {
    throw new GuardrailError("UNTERMINATED_COMMENT", "Unterminated block comment in Cypher query");
  }
  return closeIdx + 2;
}

function scanQuotedString(query: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < query.length) {
    const ch = query[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      return i + 1;
    }
    i++;
  }
  throw new GuardrailError("UNTERMINATED_STRING", "Unterminated string literal in Cypher query");
}

function scanBacktickIdent(query: string, start: number): { nextIndex: number; ident: string } {
  let i = start + 1;
  let ident = "";
  while (i < query.length) {
    if (query[i] === "`") {
      if (query[i + 1] === "`") {
        ident += "`";
        i += 2;
        continue;
      }
      return { nextIndex: i + 1, ident };
    }
    ident += query[i];
    i++;
  }
  throw new GuardrailError("UNTERMINATED_IDENT", "Unterminated backtick identifier in Cypher query");
}

function scanCypherComment(query: string, i: number): number | null {
  if (query.startsWith("//", i)) {
    return scanLineComment(query, i);
  }
  if (query.startsWith("/*", i)) {
    return scanBlockComment(query, i);
  }
  return null;
}

function scanCypherToken(query: string, i: number): { nextIndex: number; text: string } {
  const commentEnd = scanCypherComment(query, i);
  if (commentEnd !== null) {
    return { nextIndex: commentEnd, text: " " };
  }
  const ch = query[i];
  if (ch === "'" || ch === '"') {
    return { nextIndex: scanQuotedString(query, i, ch), text: " '' " };
  }
  if (ch === "`") {
    const { nextIndex, ident } = scanBacktickIdent(query, i);
    return { nextIndex, text: ` ${ident} ` };
  }
  return { nextIndex: i + 1, text: ch };
}

/**
 * Single-pass left-to-right lexical stripper for OpenCypher.
 * Removes string literals and comments accurately in one scan so a comment delimiter
 * inside a string literal (e.g. '/*') can never mask subsequent keywords like CALL/CREATE.
 */
export function stripCypherLiteralsAndComments(query: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < query.length) {
    const token = scanCypherToken(query, i);
    out.push(token.text);
    i = token.nextIndex;
  }
  return out.join("");
}

const FORBIDDEN_CYPHER_PATTERN =
  /\b(CREATE|MERGE|SET|DELETE|DETACH|REMOVE|DROP|CALL|LOAD|FOREACH|EXPLAIN|PROFILE)\b/i;

function assertNoForbiddenCypherSyntax(stripped: string): void {
  if (stripped.includes(";")) {
    throw new GuardrailError(
      "CYPHER_MULTI_STATEMENT_FORBIDDEN",
      "cypher_read does not permit semicolons or stacked statements",
    );
  }
  if (/\b_Meta\b/i.test(stripped)) {
    throw new GuardrailError(
      "CYPHER_INTERNAL_LABEL_FORBIDDEN",
      "cypher_read cannot query internal _Meta nodes",
    );
  }
  const match = FORBIDDEN_CYPHER_PATTERN.exec(stripped);
  if (match) {
    throw new GuardrailError(
      "CYPHER_WRITE_FORBIDDEN",
      `cypher_read rejected forbidden write/procedure keyword: ${match[1].toUpperCase()}`,
    );
  }
}

export function assertReadOnlyCypher(query: string): void {
  const trimmed = query.trim();
  if (!trimmed) {
    throw new GuardrailError("EMPTY_CYPHER", "Cypher query must not be empty");
  }
  const stripped = stripCypherLiteralsAndComments(trimmed);
  assertNoForbiddenCypherSyntax(stripped);
  if (!/\bRETURN\b/i.test(stripped)) {
    throw new GuardrailError(
      "CYPHER_RETURN_REQUIRED",
      "cypher_read queries must include a RETURN clause",
    );
  }
}
