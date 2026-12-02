import fs from "node:fs";
import path from "node:path";
import type { GraphStore } from "@repo-graphs/core";

export interface SyncArtifactsResult {
  artifacts_upserted: number;
  artifacts_unchanged: number;
  gates_upserted: number;
  gates_unchanged: number;
}

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "coverage", "reports", ".playbook"]);

const ROOT_CONFIG_FILES = new Set([
  "vitest.config.ts",
  "stryker.config.json",
  "eslint.config.mjs",
  "package.json",
  "CONTEXT.md",
]);

function walkFiles(baseDir: string, relPrefix = ""): string[] {
  const dir = path.join(baseDir, relPrefix);
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const results: string[] = [];
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkFiles(baseDir, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function isScriptOrWorkflow(relPath: string): boolean {
  if (relPath.startsWith("scripts/")) {
    return relPath.endsWith(".mjs") || relPath.endsWith(".ts") || relPath.endsWith(".js");
  }
  if (relPath.startsWith(".github/workflows/")) {
    return relPath.endsWith(".yml") || relPath.endsWith(".yaml");
  }
  return false;
}

function isWorkspaceSourceFile(relPath: string): boolean {
  const inWorkspace = relPath.startsWith("packages/") || relPath.startsWith("apps/");
  const isCode = relPath.endsWith(".ts") || relPath.endsWith(".tsx") || relPath.endsWith(".cjs");
  const isTest = relPath.endsWith(".test.ts") || relPath.endsWith(".test.tsx");
  return inWorkspace && isCode && !isTest;
}

function classifyArtifact(relPath: string): "file" | "package" | "sidecar" | "doc" | "spike_artifact" | null {
  if (relPath.startsWith("docs/adr/") || relPath.startsWith("plan/") || relPath === "CONTEXT.md") {
    return "doc";
  }
  if (relPath.startsWith("spikes/")) {
    return "spike_artifact";
  }
  if (relPath.startsWith("sidecars/") && (relPath.endsWith(".py") || relPath.endsWith("README.md"))) {
    return "sidecar";
  }
  if (isScriptOrWorkflow(relPath) || ROOT_CONFIG_FILES.has(relPath) || relPath === "apps/ui/index.html") {
    return "file";
  }
  return isWorkspaceSourceFile(relPath) ? "file" : null;
}

function discoverWorkspaceRoots(absRepo: string): Array<{ rel: string; kind: "package" | "sidecar" }> {
  const roots: Array<{ rel: string; kind: "package" | "sidecar" }> = [];
  const groups: Array<{ dir: string; kind: "package" | "sidecar" }> = [
    { dir: "packages", kind: "package" },
    { dir: "apps", kind: "package" },
    { dir: "sidecars", kind: "sidecar" },
  ];
  for (const g of groups) {
    const full = path.join(absRepo, g.dir);
    if (!fs.existsSync(full)) continue;
    const subs = fs
      .readdirSync(full, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !IGNORED_DIRS.has(d.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const sub of subs) {
      roots.push({ rel: `${g.dir}/${sub.name}`, kind: g.kind });
    }
  }
  return roots;
}

type UpsertArtifactFn = (payload: {
  id: string;
  path: string;
  kind: "file" | "package" | "sidecar" | "doc" | "spike_artifact" | "gate";
  summary?: string;
}) => Promise<boolean>;

function isUnchangedArtifact(
  existing: Awaited<ReturnType<GraphStore["getNodeInfo"]>>,
  payload: { path: string; kind: string; summary?: string },
): boolean {
  if (!existing || existing.label !== "Artifact") return false;
  const sameMeta =
    existing.props.path === payload.path &&
    existing.props.kind === payload.kind &&
    existing.props.status === "active";
  if (!sameMeta) return false;
  return (
    payload.summary === undefined ||
    (typeof existing.props.summary === "string" && existing.props.summary.length > 0)
  );
}

async function linkToParentPackage(
  store: GraphStore,
  graph: string,
  actor: string,
  rel: string,
  id: string,
): Promise<void> {
  const segments = rel.split("/");
  if (segments.length < 2) return;
  const parentPkg = `${segments[0]}/${segments[1]}`;
  const parentId = `art:${parentPkg}`;
  if (parentId === id || !(await store.getNodeInfo(graph, parentId))) return;

  const existingEdge = await store.queryRows(
    graph,
    `MATCH (a:Artifact {id: $src})-[:PART_OF]->(b:Artifact {id: $dst}) RETURN count(a) AS cnt`,
    { src: id, dst: parentId },
    true,
  );
  if (Number(existingEdge[0]?.cnt ?? 0) === 0) {
    await store.commitOp(graph, actor, `Link ${rel} into ${parentPkg}`, "link_nodes", {
      src: id,
      dst: parentId,
      relation: "PART_OF",
    });
  }
}

async function syncPlaybookGates(
  absRepo: string,
  upsertIfChanged: UpsertArtifactFn,
): Promise<{ gatesUpserted: number; gatesUnchanged: number }> {
  let gatesUpserted = 0;
  let gatesUnchanged = 0;
  const toolchainPath = path.join(absRepo, ".playbook", "toolchain.json");
  if (!fs.existsSync(toolchainPath)) {
    return { gatesUpserted, gatesUnchanged };
  }
  const raw = JSON.parse(fs.readFileSync(toolchainPath, "utf8")) as {
    gates?: Record<string, { tool?: string; command?: string }>;
  };
  for (const [gateName, def] of Object.entries(raw.gates ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const changed = await upsertIfChanged({
      id: `art:gate:${gateName}`,
      path: `.playbook/toolchain.json#gates.${gateName}`,
      kind: "gate",
      summary: `Playbook quality gate '${gateName}' (${def.tool ?? "unknown"})`,
    });
    if (changed) gatesUpserted++;
    else gatesUnchanged++;
  }
  return { gatesUpserted, gatesUnchanged };
}

export async function syncRepoArtifacts(
  store: GraphStore,
  graph: string,
  repoDir: string,
  actor = "cli:sync-artifacts",
): Promise<SyncArtifactsResult> {
  const absRepo = path.resolve(repoDir);
  let artifactsUpserted = 0;
  let artifactsUnchanged = 0;

  const upsertIfChanged: UpsertArtifactFn = async (payload) => {
    const existing = await store.getNodeInfo(graph, payload.id);
    if (isUnchangedArtifact(existing, payload)) {
      return false;
    }
    // Omit gate_status so existing pass/fail statuses are preserved non-destructively
    await store.commitOp(graph, actor, `Synced repo artifact ${payload.path}`, "upsert_artifact", {
      id: payload.id,
      path: payload.path,
      kind: payload.kind,
      status: "active",
      ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
    });
    return true;
  };

  for (const pkg of discoverWorkspaceRoots(absRepo)) {
    const changed = await upsertIfChanged({
      id: `art:${pkg.rel}`,
      path: pkg.rel,
      kind: pkg.kind,
      summary: `Workspace component at ${pkg.rel}`,
    });
    if (changed) artifactsUpserted++;
    else artifactsUnchanged++;
  }

  for (const rel of walkFiles(absRepo)) {
    const kind = classifyArtifact(rel);
    if (!kind) continue;
    const id = `art:${rel}`;
    const changed = await upsertIfChanged({ id, path: rel, kind });
    if (changed) artifactsUpserted++;
    else artifactsUnchanged++;
    await linkToParentPackage(store, graph, actor, rel, id);
  }

  const { gatesUpserted, gatesUnchanged } = await syncPlaybookGates(absRepo, upsertIfChanged);
  return {
    artifacts_upserted: artifactsUpserted,
    artifacts_unchanged: artifactsUnchanged,
    gates_upserted: gatesUpserted,
    gates_unchanged: gatesUnchanged,
  };
}
