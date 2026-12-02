import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  pruneWorkspaceRegistry,
  readWorkspaceRegistry,
  registerWorkspaceEntry,
  resolveRegistryPath,
} from "./registry.js";
import { runCli } from "./run.js";
import type { CliIo } from "./types.js";
import { extractServerGraphSeqs, parseWatchInterval } from "./watch.js";
import { isWriteToolName } from "./workspace.js";

describe("kg-cli host workspace registry and MCP auto-sync watcher", () => {
  const serverEvents = new Map<string, string[]>();
  const dirs: string[] = [];
  let server: http.Server;
  let baseUrl: string;

  function makeDir(prefix = "kg-watch-"): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(d);
    return d;
  }

  function makeIo(cwd: string, env: NodeJS.ProcessEnv = {}): {
    io: CliIo;
    getOut: () => string;
    getErr: () => string;
  } {
    let out = "";
    let err = "";
    const io: CliIo = {
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
      readStdin: async () => "",
      isTty: false,
      cwd,
      env: { KG_URL: baseUrl, KG_NO_AUTO_UPDATE: "1", ...env },
      scriptPath: path.join(cwd, "kg"),
      execSelf: () => 0,
      runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
      now: () => Date.now(),
      sleep: async () => {},
      fetchImpl: fetch,
    };
    return { io, getOut: () => out, getErr: () => err };
  }

  let backupFetchCount = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        const graphs = [...serverEvents.entries()].map(([graph, lines]) => ({
          graph,
          log_events: lines.length,
          db_last_seq: lines.length,
          in_sync: true,
        }));
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ status: "ok", default_graph: "demo_app", graphs }),
        );
        return;
      }
      const match = /^\/graphs\/([^/]+)\/backup$/.exec(url.pathname);
      if (match && req.method === "GET") {
        backupFetchCount++;
        const graph = decodeURIComponent(match[1]);
        if (graph === "boom_graph") {
          res.writeHead(500).end("server boom");
          return;
        }
        const lines = serverEvents.get(graph) ?? [];
        const eventsJsonl = lines.length > 0 ? `${lines.join("\n")}\n` : "";
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            graph,
            last_seq: lines.length,
            events_sha256: "abc",
            events_jsonl: eventsJsonl,
            snapshot: { graph, last_seq: lines.length, counts: { nodes: lines.length, edges: 0 }, nodes: [], edges: [] },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  afterEach(() => {
    serverEvents.clear();
    backupFetchCount = 0;
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    server.close();
  });

  it("resolves, validates, deduplicates, and sorts host registry entries and parses health seqs", () => {
    expect(resolveRegistryPath({ KG_REGISTRY_PATH: "/tmp/custom-reg.json" })).toBe(
      path.resolve("/tmp/custom-reg.json"),
    );
    expect(resolveRegistryPath({ LOCALAPPDATA: "/win/local" })).toBe(
      path.join("/win/local", "repo_graphs", "workspaces.json"),
    );
    expect(resolveRegistryPath({}, "/home/tester")).toBe(
      path.join("/home/tester", ".config", "repo_graphs", "workspaces.json"),
    );

    const root = makeDir();
    const missingReg = path.join(root, "does-not-exist.json");
    expect(readWorkspaceRegistry(missingReg)).toEqual([]);

    const badPath = path.join(root, "corrupt.json");
    fs.writeFileSync(badPath, "{not-json");
    expect(readWorkspaceRegistry(badPath)).toEqual([]);
    fs.writeFileSync(badPath, JSON.stringify({ workspaces: "not-array" }));
    expect(readWorkspaceRegistry(badPath)).toEqual([]);
    fs.writeFileSync(
      badPath,
      JSON.stringify({
        workspaces: [
          null,
          "plain",
          { kg_dir: "", graph: "g" },
          { kg_dir: "/a", graph: "" },
          { kg_dir: "/a", graph: 123 },
          { kg_dir: "/only-dir" },
          { kg_dir: path.join(root, "ws1"), graph: "g1" },
          { kg_dir: path.join(root, "ws2"), graph: "g2", updated_at: "2026-01-01T00:00:00.000Z" },
        ],
      }),
    );
    expect(readWorkspaceRegistry(badPath)).toEqual([
      { kg_dir: path.resolve(root, "ws1"), graph: "g1", updated_at: "" },
      { kg_dir: path.resolve(root, "ws2"), graph: "g2", updated_at: "2026-01-01T00:00:00.000Z" },
    ]);

    // registerWorkspaceEntry deduplicates by kg_dir and sorts entries deterministically
    const regFile = path.join(root, "reg.json");
    const regEnv = { KG_REGISTRY_PATH: regFile };
    registerWorkspaceEntry(regEnv, path.join(root, "z_ws"), "gz");
    registerWorkspaceEntry(regEnv, path.join(root, "a_ws"), "ga");
    registerWorkspaceEntry(regEnv, path.join(root, "z_ws"), "gz_updated");
    const saved = readWorkspaceRegistry(regFile);
    expect(saved.map((e) => [path.basename(e.kg_dir), e.graph])).toEqual([
      ["a_ws", "ga"],
      ["z_ws", "gz_updated"],
    ]);

    expect(extractServerGraphSeqs({ status: "ok" })).toEqual(new Map());
    expect(
      extractServerGraphSeqs({
        status: "ok",
        graphs: [
          null as unknown as string,
          "plain",
          { graph: 123, log_events: 1 },
          { graph: "no_seq" },
          { graph: "a", log_events: 4 },
          { graph: "b", event_count: 7 },
        ],
      }),
    ).toEqual(new Map([["a", 4], ["b", 7]]));

    // Dynamic write-tool detection via schema required fields
    expect(isWriteToolName("update_action_status")).toBe(true);
    expect(isWriteToolName("get_frontier")).toBe(false);
    expect(
      isWriteToolName("brand_new_write_tool", {
        name: "brand_new_write_tool",
        description: "dynamic write",
        inputSchema: { required: ["actor", "rationale", "id"] },
      }),
    ).toBe(true);
    expect(
      isWriteToolName("brand_new_read_tool", {
        name: "brand_new_read_tool",
        description: "dynamic read",
        inputSchema: { required: ["graph"] },
      }),
    ).toBe(false);
  });

  it("mirrors MCP server mutations to registered .kg/ workspaces via kg watch --once and manages workspaces", async () => {
    const hostDir = makeDir();
    const regPath = path.join(hostDir, "workspaces.json");
    const env = { KG_REGISTRY_PATH: regPath };

    // Empty registry watch pass returns 0 checked and does not hit /backup
    const emptyCtx = makeIo(hostDir, env);
    expect(await runCli(["watch", "--once"], emptyCtx.io)).toBe(0);
    expect(JSON.parse(emptyCtx.getOut())).toEqual({
      mode: "once",
      checked: 0,
      synced: 0,
      skipped: 0,
      errors: 0,
      workspaces: [],
    });
    expect(backupFetchCount).toBe(0);

    // Create workspaces: normal synced, auto_backup=false, local_ahead conflict, diverged conflict, error graph, missing
    const repoA = makeDir("repo_a_");
    const repoDisabled = makeDir("repo_disabled_");
    const repoConflict = makeDir("repo_conflict_");
    const repoDiverged = makeDir("repo_diverged_");
    const repoErr = makeDir("repo_err_");
    const missingKgDir = path.join(hostDir, "gone", ".kg");

    const writeConfig = (root: string, cfg: Record<string, unknown>) => {
      const kgDir = path.join(root, ".kg");
      fs.mkdirSync(kgDir, { recursive: true });
      fs.writeFileSync(path.join(kgDir, "config.json"), JSON.stringify(cfg));
      registerWorkspaceEntry(env, kgDir, String(cfg.graph));
      return kgDir;
    };

    const kgA = writeConfig(repoA, { graph: "proj_a", auto_backup: true });
    writeConfig(repoDisabled, { graph: "proj_a", auto_backup: false });
    const kgConflict = writeConfig(repoConflict, { graph: "proj_c", auto_backup: true });
    const kgDiverged = writeConfig(repoDiverged, { graph: "proj_d", auto_backup: true });
    writeConfig(repoErr, { graph: "boom_graph", auto_backup: true });
    registerWorkspaceEntry(env, missingKgDir, "proj_gone");

    // Seed server state (simulating an MCP HTTP client writing directly to kg-mcp)
    serverEvents.set("proj_a", ['{"seq":1,"graph":"proj_a","op":"upsert_phase"}']);
    serverEvents.set("proj_c", ['{"seq":1,"graph":"proj_c","op":"a"}']);
    serverEvents.set("proj_d", ['{"seq":1,"graph":"proj_d","op":"server_branch"}']);
    fs.writeFileSync(
      path.join(kgConflict, "events.jsonl"),
      '{"seq":1,"graph":"proj_c","op":"a"}\n{"seq":2,"graph":"proj_c","op":"local_only"}\n',
    );
    fs.writeFileSync(
      path.join(kgDiverged, "events.jsonl"),
      '{"seq":1,"graph":"proj_d","op":"local_branch"}\n',
    );

    // First watch pass syncs repoA, skips disabled/missing/conflicts, records error on boom_graph
    const pass1 = makeIo(hostDir, env);
    expect(await runCli(["watch", "--once"], pass1.io)).toBe(0);
    const pass1Json = JSON.parse(pass1.getOut()) as {
      checked: number;
      synced: number;
      skipped: number;
      errors: number;
      workspaces: Array<{ kg_dir: string; status: string; message?: string }>;
    };
    expect(pass1Json.checked).toBe(6);
    expect(pass1Json.synced).toBe(1);
    expect(pass1Json.skipped).toBe(4);
    expect(pass1Json.errors).toBe(1);
    expect(fs.readFileSync(path.join(kgA, "events.jsonl"), "utf8")).toContain('"seq":1');
    expect(fs.existsSync(path.join(kgA, "snapshot.json"))).toBe(true);
    expect(pass1Json.workspaces.find((w) => w.kg_dir === kgConflict)?.message).toContain("kg sync");
    expect(pass1Json.workspaces.find((w) => w.kg_dir === kgDiverged)?.status).toBe("skipped_conflict");
    expect(fs.readFileSync(path.join(kgConflict, "events.jsonl"), "utf8")).toContain("local_only");

    // Second pass with unchanged server seq skips fetching /backup for repoA (isLocallyUpToDate fast path)
    const fetchesBeforePass2 = backupFetchCount;
    const pass2 = makeIo(hostDir, env);
    expect(await runCli(["watch", "--once"], pass2.io)).toBe(0);
    const pass2Json = JSON.parse(pass2.getOut()) as {
      synced: number;
      workspaces: Array<{ kg_dir: string; status: string }>;
    };
    expect(pass2Json.synced).toBe(0);
    expect(pass2Json.workspaces.find((w) => w.kg_dir === kgA)?.status).toBe("in_sync");
    // Only conflict, diverged, and boom_graph fetched (not repoA!)
    expect(backupFetchCount - fetchesBeforePass2).toBe(3);

    // Simulate a new MCP write advancing proj_a to seq=2 -> watch --once picks it up automatically!
    serverEvents.set("proj_a", [
      '{"seq":1,"graph":"proj_a","op":"upsert_phase"}',
      '{"seq":2,"graph":"proj_a","op":"upsert_action"}',
    ]);
    const pass3 = makeIo(hostDir, env);
    expect(await runCli(["watch", "--once"], pass3.io)).toBe(0);
    expect(JSON.parse(pass3.getOut()).synced).toBe(1);
    expect(fs.readFileSync(path.join(kgA, "events.jsonl"), "utf8")).toContain('"seq":2');

    // kg workspaces lists entries with exists boolean and --prune cleans up missingKgDir
    const wsList = makeIo(hostDir, env);
    expect(await runCli(["workspaces"], wsList.io)).toBe(0);
    const wsListJson = JSON.parse(wsList.getOut()) as {
      count: number;
      workspaces: Array<{ kg_dir: string; exists: boolean }>;
    };
    expect(wsListJson.count).toBe(6);
    expect(wsListJson.workspaces.find((w) => w.kg_dir === kgA)?.exists).toBe(true);
    expect(wsListJson.workspaces.find((w) => w.kg_dir === path.resolve(missingKgDir))?.exists).toBe(false);

    const wsPrune = makeIo(hostDir, env);
    expect(await runCli(["workspaces", "--prune"], wsPrune.io)).toBe(0);
    const pruned = JSON.parse(wsPrune.getOut()) as { count: number; removed: string[] };
    expect(pruned.count).toBe(5);
    expect(pruned.removed).toEqual([path.resolve(missingKgDir)]);
    expect(pruneWorkspaceRegistry(env).removed).toEqual([]);

    // Watch interval validation (including exact 1000ms boundary) & bounded continuous watch loop
    expect(parseWatchInterval(undefined)).toBe(5000);
    expect(parseWatchInterval("abc")).toBe(5000);
    expect(parseWatchInterval(999)).toBe(5000);
    expect(parseWatchInterval(1000)).toBe(1000);
    expect(parseWatchInterval("2500")).toBe(2500);

    const loopCtx = makeIo(hostDir, env);
    expect(await runCli(["watch", "--interval", "1000", "--max-ticks", "1"], loopCtx.io)).toBe(0);
    expect(JSON.parse(loopCtx.getOut()).mode).toBe("stopped");
    expect(loopCtx.getErr()).toContain("[kg watch]");

    // Silent watch tick when synced === 0 && errors === 0 emits no stderr noise
    const cleanReg = path.join(hostDir, "clean-reg.json");
    const cleanEnv = { KG_REGISTRY_PATH: cleanReg };
    registerWorkspaceEntry(cleanEnv, kgA, "proj_a");
    const silentLoop = makeIo(hostDir, cleanEnv);
    expect(await runCli(["watch", "--interval", "1000", "--max-ticks", "1"], silentLoop.io)).toBe(0);
    expect(silentLoop.getErr()).toBe("");
  });
});
