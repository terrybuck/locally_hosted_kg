import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkspaceRegistryEntry } from "./types.js";

export function resolveRegistryPath(env: NodeJS.ProcessEnv, homedir = os.homedir()): string {
  if (env.KG_REGISTRY_PATH) {
    return path.resolve(env.KG_REGISTRY_PATH);
  }
  if (env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, "repo_graphs", "workspaces.json");
  }
  return path.join(homedir, ".config", "repo_graphs", "workspaces.json");
}

function isValidRegistryEntry(item: unknown): item is WorkspaceRegistryEntry {
  if (typeof item !== "object" || item === null) return false;
  const rec = item as Record<string, unknown>;
  return (
    typeof rec.kg_dir === "string" &&
    rec.kg_dir.length > 0 &&
    typeof rec.graph === "string" &&
    rec.graph.length > 0
  );
}

export function readWorkspaceRegistry(registryPath: string): WorkspaceRegistryEntry[] {
  if (!fs.existsSync(registryPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8")) as { workspaces?: unknown };
    if (!Array.isArray(parsed?.workspaces)) return [];
    return parsed.workspaces.filter(isValidRegistryEntry).map((entry) => ({
      kg_dir: path.resolve(entry.kg_dir),
      graph: entry.graph,
      updated_at: typeof entry.updated_at === "string" ? entry.updated_at : "",
    }));
  } catch {
    return [];
  }
}

export function writeWorkspaceRegistry(
  registryPath: string,
  entries: WorkspaceRegistryEntry[],
): void {
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  const sorted = [...entries].sort((a, b) => a.kg_dir.localeCompare(b.kg_dir));
  const payload = `${JSON.stringify({ version: 1, workspaces: sorted }, null, 2)}\n`;
  const tmpPath = `${registryPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, payload, "utf8");
  try {
    fs.renameSync(tmpPath, registryPath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function registerWorkspaceEntry(
  env: NodeJS.ProcessEnv,
  kgDir: string,
  graph: string,
): void {
  try {
    const registryPath = resolveRegistryPath(env);
    const absKgDir = path.resolve(kgDir);
    const existing = readWorkspaceRegistry(registryPath).filter((e) => e.kg_dir !== absKgDir);
    existing.push({ kg_dir: absKgDir, graph, updated_at: new Date().toISOString() });
    writeWorkspaceRegistry(registryPath, existing);
  } catch {
    // Best-effort host registry update; never fail a normal CLI operation.
  }
}

export function pruneWorkspaceRegistry(env: NodeJS.ProcessEnv): {
  registryPath: string;
  entries: WorkspaceRegistryEntry[];
  removed: string[];
} {
  const registryPath = resolveRegistryPath(env);
  const current = readWorkspaceRegistry(registryPath);
  const kept: WorkspaceRegistryEntry[] = [];
  const removed: string[] = [];
  for (const entry of current) {
    if (fs.existsSync(path.join(entry.kg_dir, "config.json"))) {
      kept.push(entry);
    } else {
      removed.push(entry.kg_dir);
    }
  }
  if (removed.length > 0) {
    writeWorkspaceRegistry(registryPath, kept);
  }
  return { registryPath, entries: kept, removed };
}
