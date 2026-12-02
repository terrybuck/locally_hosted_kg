import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runCli } from "./run.js";
import type { CliIo } from "./types.js";
import { sha256Hex } from "./updater.js";
import { classifySyncState, discoverWorkspace, sanitizeGraphName } from "./workspace.js";

interface ServerGraphState {
  events: string[];
}

async function readReqJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function sendMockJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function handleMockBackup(
  states: Map<string, ServerGraphState>,
  graph: string,
  res: http.ServerResponse,
): void {
  const st = states.get(graph) ?? { events: [] };
  const jsonl = st.events.length === 0 ? "" : `${st.events.join("\n")}\n`;
  sendMockJson(res, 200, {
    graph,
    last_seq: st.events.length,
    events_sha256: sha256Hex(jsonl),
    events_jsonl: jsonl,
    snapshot: { graph, last_seq: st.events.length, counts: { nodes: st.events.length, edges: 0 }, nodes: [], edges: [] },
  });
}

async function handleMockRestore(
  states: Map<string, ServerGraphState>,
  graph: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = (await readReqJson(req)) as { events_jsonl: string; force?: boolean };
  const st = states.get(graph) ?? { events: [] };
  const incoming = body.events_jsonl.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const relation = classifySyncState(incoming, st.events);
  if ((relation === "server_ahead" || relation === "diverged") && !body.force) {
    const code = relation === "server_ahead" ? "SERVER_AHEAD" : "HISTORY_DIVERGED";
    sendMockJson(res, 409, { error: code, message: `Conflict (${code}) for ${graph}` });
    return;
  }
  if (relation === "in_sync") {
    sendMockJson(res, 200, {
      status: "in_sync",
      graph,
      previous_seq: st.events.length,
      last_seq: incoming.length,
      events_applied: 0,
      forced: false,
    });
    return;
  }
  const prev = st.events.length;
  states.set(graph, { events: incoming });
  sendMockJson(res, 200, {
    status: "restored",
    graph,
    previous_seq: prev,
    last_seq: incoming.length,
    events_applied: incoming.length,
    forced: Boolean(body.force),
  });
}

async function handleMockMcp(
  states: Map<string, ServerGraphState>,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const body = (await readReqJson(req)) as {
    id: number;
    method: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  };
  if (body.method === "tools/list") {
    sendMockJson(res, 200, {
      jsonrpc: "2.0",
      id: body.id,
      result: {
        tools: [
          {
            name: "update_action_status",
            description: "Update status",
            inputSchema: {
              type: "object",
              required: ["id", "status", "actor", "rationale"],
              properties: {
                graph: { type: "string" },
                id: { type: "string" },
                status: { type: "string" },
                actor: { type: "string" },
                rationale: { type: "string" },
              },
            },
          },
        ],
      },
    });
    return;
  }
  const args = body.params?.arguments ?? {};
  const graph = String(args.graph ?? "demo_app");
  const st = states.get(graph) ?? { events: [] };
  const nextSeq = st.events.length + 1;
  st.events.push(JSON.stringify({ seq: nextSeq, graph, op: body.params?.name, id: args.id }));
  states.set(graph, st);
  sendMockJson(res, 200, {
    jsonrpc: "2.0",
    id: body.id,
    result: { content: [{ type: "text", text: JSON.stringify({ seq: nextSeq, id: args.id, graph }) }] },
  });
}

function makeMockSyncServer(states: Map<string, ServerGraphState>): http.Server {
  return http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    if (url === "/health" && req.method === "GET") {
      sendMockJson(res, 200, { status: "ok", default_graph: "demo_app", graphs: [] });
      return;
    }
    const backupMatch = /^\/graphs\/([^/]+)\/backup$/.exec(url);
    if (backupMatch && req.method === "GET") {
      handleMockBackup(states, decodeURIComponent(backupMatch[1]), res);
      return;
    }
    const restoreMatch = /^\/graphs\/([^/]+)\/restore$/.exec(url);
    if (restoreMatch && req.method === "POST") {
      await handleMockRestore(states, decodeURIComponent(restoreMatch[1]), req, res);
      return;
    }
    if (url === "/mcp" && req.method === "POST") {
      await handleMockMcp(states, req, res);
      return;
    }
    res.writeHead(404).end();
  });
}

describe("kg-cli repo-local & local-folder .kg/ workspace sync", () => {
  const states = new Map<string, ServerGraphState>();
  const dirs: string[] = [];
  let server: http.Server;
  let baseUrl: string;

  function makeDir(name = "kg-ws-"): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
    dirs.push(d);
    return d;
  }

  async function runIn(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
    let out = "";
    let err = "";
    const regPath = path.join(cwd, ".test-registry.json");
    const io: CliIo = {
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
      readStdin: async () => "",
      isTty: false,
      cwd,
      env: { KG_URL: baseUrl, KG_NO_AUTO_UPDATE: "1", KG_REGISTRY_PATH: regPath, ...env },
      scriptPath: path.join(cwd, "kg"),
      execSelf: () => 0,
      runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
      now: () => Date.now(),
      fetchImpl: fetch,
    };
    const code = await runCli(args, io);
    return { code, out, err };
  }

  beforeAll(async () => {
    server = makeMockSyncServer(states);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  afterEach(() => {
    states.clear();
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    server.close();
  });

  it("sanitizes folder names, discovers .kg/ across nested local folders, and validates bad config.json", () => {
    expect(sanitizeGraphName("My Local Folder!!")).toBe("My_Local_Folder");
    expect(sanitizeGraphName("___")).toBe("default");
    expect(classifySyncState(["a"], ["a"])).toBe("in_sync");
    expect(classifySyncState(['{ "seq": 1 }'], ['{"seq":1}'])).toBe("in_sync");
    expect(classifySyncState(["a"], ["a", "b"])).toBe("server_ahead");
    expect(classifySyncState(["a", "b"], ["a"])).toBe("local_ahead");
    expect(classifySyncState(["a", "x"], ["a", "y"])).toBe("diverged");

    const root = makeDir();
    const nested = path.join(root, "sub", "deep");
    fs.mkdirSync(nested, { recursive: true });
    expect(discoverWorkspace(nested)).toBeUndefined();

    // Plain local folder (no .git!) with .kg/config.json + custom relative backup_dir + url
    const kgDir = path.join(root, ".kg");
    fs.mkdirSync(kgDir, { recursive: true });
    fs.writeFileSync(
      path.join(kgDir, "config.json"),
      JSON.stringify({ graph: "local_proj", backup_dir: "data/kg-backups", auto_backup: false, url: "http://127.0.0.1:9999/" }),
    );
    const found = discoverWorkspace(nested);
    expect(found?.config).toEqual({
      graph: "local_proj",
      backup_dir: "data/kg-backups",
      auto_backup: false,
      url: "http://127.0.0.1:9999",
    });
    expect(found?.backupDir).toBe(path.join(root, "data", "kg-backups"));

    // Explicit --dir works with both root folder and direct .kg folder
    expect(discoverWorkspace(os.tmpdir(), root)?.config.graph).toBe("local_proj");
    expect(discoverWorkspace(os.tmpdir(), kgDir)?.config.graph).toBe("local_proj");

    // Invalid config.json cases
    fs.writeFileSync(path.join(kgDir, "config.json"), "{bad");
    expect(() => discoverWorkspace(root)).toThrow(/Invalid JSON/);
    fs.writeFileSync(path.join(kgDir, "config.json"), "[1]");
    expect(() => discoverWorkspace(root)).toThrow(/must be a JSON object/);
    fs.writeFileSync(path.join(kgDir, "config.json"), JSON.stringify({ graph: "bad name!" }));
    expect(() => discoverWorkspace(root)).toThrow(/valid string "graph"/);
  });

  it("initializes .kg/ in a local folder, pulls existing server events, auto-detects graph, and auto-backs up writes", async () => {
    states.set("my_local", { events: ['{"seq":1,"graph":"my_local","op":"upsert_phase"}'] });
    const folder = makeDir("my_local_");
    const subDir = path.join(folder, "nested");
    fs.mkdirSync(subDir, { recursive: true });

    // 1. kg init pulls server backup into <folder>/.kg/
    const initRes = await runIn(folder, ["init", "my_local"]);
    expect(initRes.code).toBe(0);
    const initJson = JSON.parse(initRes.out);
    expect(initJson).toMatchObject({ status: "initialized", graph: "my_local", sync_action: "backed_up", last_seq: 1 });
    expect(fs.existsSync(path.join(folder, ".kg", "config.json"))).toBe(true);
    expect(fs.readFileSync(path.join(folder, ".kg", "events.jsonl"), "utf8")).toContain('"seq":1');

    // 2. Running health from a nested subfolder discovers .kg/config.json
    const healthRes = await runIn(subDir, ["health"]);
    expect(healthRes.code).toBe(0);
    expect(JSON.parse(healthRes.out).workspace.graph).toBe("my_local");

    // 3. Running a write command auto-selects graph=my_local and auto-backs up seq 2 into .kg/!
    const writeRes = await runIn(subDir, [
      "set-status",
      "act:1",
      "in_progress",
      "-a",
      "agent:antigravity",
      "-r",
      "start",
    ]);
    expect(writeRes.code).toBe(0);
    expect(JSON.parse(writeRes.out)).toEqual({ seq: 2, id: "act:1", graph: "my_local" });
    expect(fs.readFileSync(path.join(folder, ".kg", "events.jsonl"), "utf8")).toContain('"seq":2');
    expect(JSON.parse(fs.readFileSync(path.join(folder, ".kg", "snapshot.json"), "utf8")).last_seq).toBe(2);

    // 4. --no-backup skips updating local .kg/
    const noBakRes = await runIn(subDir, [
      "set-status",
      "act:2",
      "in_progress",
      "-a",
      "agent:antigravity",
      "-r",
      "skip backup",
      "--no-backup",
    ]);
    expect(noBakRes.code).toBe(0);
    expect(fs.readFileSync(path.join(folder, ".kg", "events.jsonl"), "utf8")).not.toContain('"seq":3');

    // 5. Batch write also triggers auto-backup (pulls seq 3 and seq 4!)
    const batchRes = await runIn(subDir, [
      "batch",
      "--input",
      JSON.stringify([{ tool: "set-status", args: { id: "act:3", status: "in_progress", actor: "ai", rationale: "b" } }]),
    ]);
    expect(batchRes.code).toBe(0);
    expect(fs.readFileSync(path.join(folder, ".kg", "events.jsonl"), "utf8")).toContain('"seq":4');
  });

  it("supports init --no-sync, custom --backup-dir, backup, restore, and bidirectional sync including conflicts", async () => {
    const folder = makeDir();
    const customBackupDir = path.join(folder, "custom-store");

    // Init with --no-sync and custom absolute --backup-dir
    const initNoSync = await runIn(folder, [
      "init",
      "proj_a",
      "--backup-dir",
      customBackupDir,
      "--no-sync",
      "--no-auto-backup",
    ]);
    expect(initNoSync.code).toBe(0);
    expect(JSON.parse(initNoSync.out)).toMatchObject({
      status: "initialized",
      graph: "proj_a",
      backup_dir: customBackupDir,
      sync_action: "skipped",
    });

    // Restore fails cleanly when events.jsonl does not exist yet
    const missingRestore = await runIn(folder, ["restore"]);
    expect(missingRestore.code).toBe(2);
    expect(JSON.parse(missingRestore.err).error).toBe("VALIDATION_ERROR");

    // Seed local backup with 2 events and run `kg sync` -> restores to empty server!
    fs.mkdirSync(customBackupDir, { recursive: true });
    fs.writeFileSync(
      path.join(customBackupDir, "events.jsonl"),
      '{"seq":1,"graph":"proj_a","op":"a"}\n{"seq":2,"graph":"proj_a","op":"b"}\n',
    );
    const syncLocalAhead = await runIn(folder, ["sync"]);
    expect(syncLocalAhead.code).toBe(0);
    expect(JSON.parse(syncLocalAhead.out).status).toBe("restored");
    expect(states.get("proj_a")?.events).toHaveLength(2);

    // Second sync reports in_sync
    const syncSame = await runIn(folder, ["sync"]);
    expect(syncSame.code).toBe(0);
    expect(JSON.parse(syncSame.out).status).toBe("in_sync");

    // Server advances to seq 3 -> `kg sync` backs up server -> local!
    states.get("proj_a")?.events.push('{"seq":3,"graph":"proj_a","op":"c"}');
    const syncServerAhead = await runIn(folder, ["sync"]);
    expect(syncServerAhead.code).toBe(0);
    expect(JSON.parse(syncServerAhead.out).status).toBe("backed_up");
    expect(fs.readFileSync(path.join(customBackupDir, "events.jsonl"), "utf8")).toContain('"seq":3');

    // Diverge local branch history -> sync & restore fail with SYNC_CONFLICT until --force
    fs.writeFileSync(
      path.join(customBackupDir, "events.jsonl"),
      '{"seq":1,"graph":"proj_a","op":"a"}\n{"seq":2,"graph":"proj_a","op":"branch_b"}\n',
    );
    const syncConflict = await runIn(folder, ["sync"]);
    expect(syncConflict.code).toBe(1);
    expect(JSON.parse(syncConflict.err)).toMatchObject({
      error: "SYNC_CONFLICT",
      hint: expect.stringContaining("npm run restore"),
    });

    const restoreConflict = await runIn(folder, ["restore"]);
    expect(restoreConflict.code).toBe(1);
    expect(JSON.parse(restoreConflict.err)).toMatchObject({
      error: "SYNC_CONFLICT",
      details: { server_code: "HISTORY_DIVERGED" },
    });

    // Force sync overwrites server from local branch
    const forcedSync = await runIn(folder, ["sync", "--force"]);
    expect(forcedSync.code).toBe(0);
    expect(JSON.parse(forcedSync.out)).toMatchObject({ status: "restored", forced: true, last_seq: 2 });

    // Writing when workspace has auto_backup=false skips automatic backup
    const writeNoAuto = await runIn(folder, [
      "set-status",
      "act:no-auto",
      "in_progress",
      "-a",
      "ai",
      "-r",
      "no auto",
    ]);
    expect(writeNoAuto.code).toBe(0);
    expect(fs.readFileSync(path.join(customBackupDir, "events.jsonl"), "utf8")).not.toContain("act:no-auto");

    // Force restore overwrites server from local branch again
    const forcedRestore = await runIn(folder, ["restore", "--force"]);
    expect(forcedRestore.code).toBe(0);
    expect(JSON.parse(forcedRestore.out)).toMatchObject({ status: "restored", forced: true, last_seq: 2 });

    // Explicit backup with --dir and --graph works even without .kg/config.json; init derives folder name when omitted
    const plainDir = makeDir("my_plain_folder_");
    const noWs = await runIn(plainDir, ["backup"]);
    expect(noWs.code).toBe(2);
    expect(JSON.parse(noWs.err).hint).toContain("kg init");
    const explicitBackup = await runIn(plainDir, ["backup", "--dir", plainDir, "-g", "proj_a"]);
    expect(explicitBackup.code).toBe(0);
    expect(fs.existsSync(path.join(plainDir, ".kg", "events.jsonl"))).toBe(true);

    const autoNamed = makeDir("auto_proj_");
    const initAuto = await runIn(autoNamed, ["init", "--no-sync"]);
    expect(initAuto.code).toBe(0);
    expect(JSON.parse(initAuto.out).graph).toBe(sanitizeGraphName(path.basename(autoNamed)));
  });

  it("restores existing local events during kg init, preserves existing config, and handles 403/400/500 errors", async () => {
    const folder = makeDir();
    const kgDir = path.join(folder, ".kg");
    fs.mkdirSync(kgDir, { recursive: true });
    fs.writeFileSync(path.join(kgDir, "events.jsonl"), '{"seq":1,"graph":"seed_g","op":"x"}\n');

    const initRes = await runIn(folder, ["init", "seed_g", "--url", baseUrl, "--backup-dir", "."]);
    expect(initRes.code).toBe(0);
    expect(JSON.parse(initRes.out).sync_action).toBe("restored");

    // Re-running kg init when server is ahead pulls newer events AND preserves existing config fields
    states.set("seed_g", {
      events: [
        '{"seq":1,"graph":"seed_g","op":"x"}',
        '{"seq":2,"graph":"seed_g","op":"server_new"}',
      ],
    });
    const reinitRes = await runIn(folder, ["init"]);
    expect(reinitRes.code).toBe(0);
    expect(JSON.parse(reinitRes.out)).toMatchObject({
      graph: "seed_g",
      sync_action: "backed_up",
      last_seq: 2,
    });
    const savedCfg = JSON.parse(fs.readFileSync(path.join(kgDir, "config.json"), "utf8")) as {
      graph: string;
      url?: string;
      backup_dir?: string;
    };
    expect(savedCfg.url).toBe(baseUrl);
    expect(savedCfg.backup_dir).toBe(".");

    // Diverged local events during kg init surfaces SYNC_CONFLICT without clobbering
    fs.writeFileSync(path.join(kgDir, "events.jsonl"), '{"seq":1,"graph":"seed_g","op":"diverged"}\n');
    const divInit = await runIn(folder, ["init"]);
    expect(divInit.code).toBe(1);
    expect(JSON.parse(divInit.err).error).toBe("SYNC_CONFLICT");
    // Restore clean local file so subsequent tests stay aligned
    fs.writeFileSync(
      path.join(kgDir, "events.jsonl"),
      '{"seq":1,"graph":"seed_g","op":"x"}\n{"seq":2,"graph":"seed_g","op":"server_new"}\n',
    );

    // Verify config saved url and works with empty KG_URL env
    const healthRes = await runIn(folder, ["health"], { KG_URL: "" });
    expect(healthRes.code).toBe(0);
    expect(JSON.parse(healthRes.out).url).toBe(baseUrl);

    // Invalid graph name rejected on init
    const badInit = await runIn(folder, ["init", "bad graph!"]);
    expect(badInit.code).toBe(2);
    expect(JSON.parse(badInit.err).error).toBe("VALIDATION_ERROR");

    // Writing to a different graph than workspace skips auto-backup
    const otherWrite = await runIn(folder, [
      "set-status",
      "act:9",
      "in_progress",
      "-g",
      "other_graph",
      "-a",
      "ai",
      "-r",
      "other",
    ]);
    expect(otherWrite.code).toBe(0);
    expect(fs.readFileSync(path.join(kgDir, "events.jsonl"), "utf8")).not.toContain("other_graph");

    // Auto-backup HTTP failure emits stderr warning without failing the committed write
    let out = "";
    let err = "";
    const warnCode = await runCli(
      ["set-status", "act:10", "in_progress", "-a", "ai", "-r", "warn-test"],
      {
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
        readStdin: async () => "",
        isTty: false,
        cwd: folder,
        env: { KG_URL: baseUrl, KG_NO_AUTO_UPDATE: "1", KG_REGISTRY_PATH: path.join(folder, ".reg.json") },
        scriptPath: path.join(folder, "kg"),
        execSelf: () => 0,
        runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
        now: () => Date.now(),
        fetchImpl: async (input, init) => {
          if (String(input).includes("/backup")) {
            return new Response("boom", { status: 500 });
          }
          return fetch(input, init);
        },
      },
    );
    expect(warnCode).toBe(0);
    expect(JSON.parse(out).id).toBe("act:10");
    expect(err).toContain("Warning: auto-backup");

    // HTTP 403 and 400 restore failures map to GUARDRAIL_ERROR; HTTP 500 maps to TOOL_ERROR
    const runRestoreMockStatus = async (status: number, body: string) => {
      let rErr = "";
      const code = await runCli(["restore"], {
        stdout: () => {},
        stderr: (s) => { rErr += s; },
        readStdin: async () => "",
        isTty: false,
        cwd: folder,
        env: { KG_URL: baseUrl, KG_NO_AUTO_UPDATE: "1", KG_REGISTRY_PATH: path.join(folder, ".reg.json") },
        scriptPath: path.join(folder, "kg"),
        execSelf: () => 0,
        runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
        now: () => Date.now(),
        fetchImpl: async () => new Response(body, { status }),
      });
      return { code, parsed: JSON.parse(rErr) as Record<string, unknown> };
    };

    const forbidden = await runRestoreMockStatus(
      403,
      JSON.stringify({ error: "FORCE_RESTORE_FORBIDDEN", message: "blocked over http" }),
    );
    expect(forbidden.code).toBe(1);
    expect(forbidden.parsed).toMatchObject({
      error: "GUARDRAIL_ERROR",
      details: { server_code: "FORCE_RESTORE_FORBIDDEN" },
    });

    const emptyErr = await runRestoreMockStatus(
      400,
      JSON.stringify({ error: "EMPTY_RESTORE_FORBIDDEN", message: "cannot wipe" }),
    );
    expect(emptyErr.code).toBe(1);
    expect(emptyErr.parsed).toMatchObject({
      error: "GUARDRAIL_ERROR",
      details: { server_code: "EMPTY_RESTORE_FORBIDDEN" },
    });

    const serverErr = await runRestoreMockStatus(500, "bad");
    expect(serverErr.code).toBe(1);
    expect(String(serverErr.parsed.message)).toContain("Restore failed (HTTP 500)");
  });
});
