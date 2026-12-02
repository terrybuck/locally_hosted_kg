import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseMcpHttpBody } from "./client.js";
import { runCli } from "./run.js";
import type { CliIo } from "./types.js";
import { sha256Hex } from "./updater.js";

const MOCK_TOOLS = [
  {
    name: "get_frontier",
    description: "Compute frontier",
    inputSchema: {
      type: "object",
      properties: {
        graph: { type: "string" },
        phase: { type: "string" },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "get_pending_decisions",
    description: "Pending decisions",
    inputSchema: {
      type: "object",
      properties: { graph: { type: "string" } },
    },
  },
  {
    name: "audit_graph",
    description: "Audit graph",
    inputSchema: {
      type: "object",
      properties: { graph: { type: "string" }, stale_days: { type: "integer" } },
    },
  },
  {
    name: "update_action_status",
    description: "Update action status",
    inputSchema: {
      type: "object",
      required: ["id", "status", "actor", "rationale"],
      properties: {
        graph: { type: "string" },
        id: { type: "string" },
        status: { type: "string" },
        evidence: { type: "string" },
        actor: { type: "string" },
        rationale: { type: "string" },
      },
    },
  },
  {
    name: "custom_dynamic_tool",
    description: "Dynamically discovered tool",
    inputSchema: {
      type: "object",
      required: ["tag"],
      properties: {
        tag: { type: "string" },
        count: { type: "integer" },
        dry: { type: "boolean" },
      },
    },
  },
];

function handleMockToolCall(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (name === "update_action_status" && args.status === "done" && !args.evidence) {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({ error: "EVIDENCE_REQUIRED", message: "Evidence is required for done" }),
          },
        ],
      },
    };
  }
  const responses: Record<string, unknown> = {
    get_frontier: {
      ready: [{ id: "act:1", title: "Ready Slice", priority: "p1", unlocks_count: 2 }],
      in_progress: [],
      blocked: [],
      containers: [],
      echo: args,
    },
    get_pending_decisions: { proposed_decisions: [], proposed_supersedes: [] },
    audit_graph: { summary: { orphans: 0, deadlocks: 0 } },
  };
  const payload = responses[name] ?? { ok: true, tool: name, args };
  return {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: JSON.stringify(payload) }] },
  };
}

async function handleMockMcpPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  useSse: boolean,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    id: number;
    method: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  };
  const rpcPayload =
    body.method === "tools/list"
      ? { jsonrpc: "2.0", id: body.id, result: { tools: MOCK_TOOLS } }
      : handleMockToolCall(body.id, body.params?.name ?? "", body.params?.arguments ?? {});

  if (useSse) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`event: message\ndata: ${JSON.stringify(rpcPayload)}\n\n`);
  } else {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(rpcPayload));
  }
}

describe("kg-cli end-to-end HTTP dispatch tests", () => {
  let server: http.Server;
  let baseUrl: string;
  let tmpDir: string;
  let bundleBytes: Buffer;
  let bundleSha: string;
  let useSse = false;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-run-test-"));
    bundleBytes = Buffer.from("#!/usr/bin/env node\n// server-bundle\n", "utf8");
    bundleSha = sha256Hex(bundleBytes);

    server = http.createServer(async (req, res) => {
      if (req.url === "/health" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            default_graph: "demo_app",
            graphs: [{ graph: "demo_app", event_count: 5, in_sync: true }],
            cli_version: "0.1.0",
            cli_sha256: bundleSha,
          }),
        );
        return;
      }
      if (req.url === "/cli/version" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "0.1.0", sha256: bundleSha, size: bundleBytes.length }));
        return;
      }
      if (req.url === "/cli/kg.mjs" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/javascript",
          "X-KG-CLI-Version": "0.1.0",
          "X-KG-CLI-SHA256": bundleSha,
        });
        res.end(bundleBytes);
        return;
      }
      if (req.url === "/mcp" && req.method === "POST") {
        await handleMockMcpPost(req, res, useSse);
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function exec(
    args: string[],
    opts: { stdin?: string; env?: NodeJS.ProcessEnv; isTty?: boolean; scriptPath?: string } = {},
  ) {
    let out = "";
    let err = "";
    const scriptPath = opts.scriptPath ?? path.join(tmpDir, "installed-kg");
    if (!fs.existsSync(scriptPath)) {
      fs.writeFileSync(scriptPath, bundleBytes);
    }
    const io: CliIo = {
      stdout: (s) => { out += s; },
      stderr: (s) => { err += s; },
      readStdin: async () => opts.stdin ?? "",
      isTty: opts.isTty ?? false,
      cwd: tmpDir,
      env: { KG_URL: baseUrl, KG_CACHE_DIR: tmpDir, ...opts.env },
      scriptPath,
      execSelf: () => 0,
      runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
      now: () => Date.now(),
      fetchImpl: fetch,
    };
    const code = await runCli(args, io);
    return { code, out, err };
  }

  it("handles built-in meta commands: help, version, prompt, health, tools, schema", async () => {
    expect((await exec(["--help"])).out).toContain("SESSION, WORKSPACE (.kg/) & DISCOVERY:");
    expect((await exec(["help"])).out).toContain("SESSION, WORKSPACE (.kg/) & DISCOVERY:");
    expect((await exec(["brief", "--help"])).out).toContain("SESSION, WORKSPACE (.kg/) & DISCOVERY:");
    expect((await exec(["--version"])).out).toContain('"version":"0.1.0"');
    expect((await exec(["prompt"])).out).toContain("kg brief --summary");
    expect((await exec(["instructions"])).out).toContain("kg brief --summary");

    const health = await exec(["doctor"]);
    expect(health.code).toBe(0);
    const healthJson = JSON.parse(health.out);
    expect(healthJson.status).toBe("ok");
    expect(healthJson.cli.in_sync).toBe(true);
    expect(healthJson.cli.server_version).toBe("0.1.0");
    expect(healthJson.cli.server_sha256).toBe(bundleSha);

    const tools = await exec(["tools"]);
    expect(tools.code).toBe(0);
    const toolsJson = JSON.parse(tools.out);
    expect(toolsJson.count).toBe(MOCK_TOOLS.length);
    expect(toolsJson.tools.find((t: { tool: string }) => t.tool === "get_frontier").command).toBe("frontier");
    expect(toolsJson.tools.find((t: { tool: string }) => t.tool === "custom_dynamic_tool").command).toBe(
      "call custom_dynamic_tool",
    );
    expect(toolsJson.tools.find((t: { tool: string }) => t.tool === "custom_dynamic_tool").required).toEqual([
      "tag",
    ]);

    const schema = await exec(["schema", "frontier"]);
    expect(schema.code).toBe(0);
    expect(JSON.parse(schema.out).tool).toBe("get_frontier");

    const cmdHelp = await exec(["frontier", "--help"]);
    expect(cmdHelp.code).toBe(0);
    expect(JSON.parse(cmdHelp.out).tool).toBe("get_frontier");

    const missingSchema = await exec(["schema"]);
    expect(missingSchema.code).toBe(2);
    expect(JSON.parse(missingSchema.err)).toMatchObject({ error: "USAGE_ERROR", hint: expect.stringContaining("kg tools") });
    const unknownSchema = await exec(["schema", "nope"]);
    expect(unknownSchema.code).toBe(2);
    expect(JSON.parse(unknownSchema.err).error).toBe("UNKNOWN_COMMAND");
  });

  it("runs brief, aliased read/write commands, dynamic server tools, --stdin, --dry-run, --fields, and SSE", async () => {
    const brief = await exec(["brief", "-g", "custom_g", "--summary"]);
    expect(brief.code).toBe(0);
    expect(brief.out).toContain("KG ok  graph=custom_g");
    expect(brief.out).toContain("READY (1):");
    expect(brief.out).toContain("AUDIT: orphans=0  deadlocks=0");

    // SSE transport works identically
    useSse = true;
    const frontier = await exec(["frontier", "-p", "phase:mvp", "-l", "5", "--fields", "ready"]);
    useSse = false;
    expect(frontier.code).toBe(0);
    expect(Object.keys(JSON.parse(frontier.out))).toEqual(["ready"]);

    // Dry-run write with --input - (reads stdin)
    const dryWrite = await exec(
      ["set-status", "--input", "-", "--dry-run", "-a", "agent:ai", "-r", "done"],
      { stdin: JSON.stringify({ id: "act:1", status: "done", evidence: "PR #9" }) },
    );
    expect(dryWrite.code).toBe(0);
    expect(JSON.parse(dryWrite.out)).toEqual({
      dry_run: true,
      tool: "update_action_status",
      arguments: { id: "act:1", status: "done", evidence: "PR #9", actor: "agent:ai", rationale: "done" },
    });

    // Dynamic server tool invocation both via `call` and direct name
    const dyn = await exec(["custom_dynamic_tool", "--tag", "v1", "--count", "3", "--dry"]);
    expect(dyn.code).toBe(0);
    expect(JSON.parse(dyn.out).args).toEqual({ tag: "v1", count: 3, dry: true });

    const viaCall = await exec(["call", "custom_dynamic_tool", "--input", '{"tag":"v2"}']);
    expect(viaCall.code).toBe(0);
    expect(JSON.parse(viaCall.out).args).toEqual({ tag: "v2" });

    expect((await exec(["call"])).code).toBe(2);
    const badCmd = await exec(["does_not_exist"]);
    expect(badCmd.code).toBe(2);
    expect(JSON.parse(badCmd.err).error).toBe("UNKNOWN_COMMAND");
  });

  it("supports batch execution with stop-on-error, --continue-on-error, defaults, and --dry-run", async () => {
    const steps = JSON.stringify([
      { tool: "frontier", args: { limit: 1 } },
      { tool: "update_action_status", args: { id: "act:1", status: "done", actor: "explicit_actor", rationale: "r" } },
    ]);

    // Default stops on guardrail error
    const stopRes = await exec(["batch", "--input", steps]);
    expect(stopRes.code).toBe(1);
    const stopErr = JSON.parse(stopRes.err);
    expect(stopErr.error).toBe("GUARDRAIL_ERROR");
    expect(stopErr.details).toEqual({ server_code: "EVIDENCE_REQUIRED" });

    // --continue-on-error captures error inline and injects graph default
    const contRes = await exec(["batch", "--stdin", "--continue-on-error", "-g", "demo"], {
      stdin: steps,
    });
    expect(contRes.code).toBe(0);
    const parsed = JSON.parse(contRes.out);
    expect(parsed.count).toBe(2);
    expect(parsed.results[0].ok).toBe(true);
    expect(parsed.results[0].data.echo).toEqual({ limit: 1, graph: "demo" });
    expect(parsed.results[1].ok).toBe(false);
    expect(parsed.results[1].error.error).toBe("GUARDRAIL_ERROR");

    // --dry-run in batch injects actor only when missing (does not overwrite explicit_actor)
    const dryBatch = await exec(["batch", "--input", steps, "--dry-run", "-a", "fallback_ai", "-g", "demo"]);
    expect(dryBatch.code).toBe(0);
    const dryJson = JSON.parse(dryBatch.out);
    expect(dryJson.results[0]).toEqual({
      tool: "get_frontier",
      dry_run: true,
      arguments: { limit: 1, graph: "demo", actor: "fallback_ai" },
    });
    expect(dryJson.results[1].arguments.actor).toBe("explicit_actor");

    expect((await exec(["batch"])).code).toBe(2);
    expect((await exec(["batch", "--input", "not-json"])).code).toBe(2);
    expect((await exec(["batch", "--input", '{"not":"array"}'])).code).toBe(2);
  });

  it("returns exit code 3 on unreachable server and validates SSE empty payload", async () => {
    const dead = await exec(["health", "--url", "http://127.0.0.1:1", "--timeout", "300"]);
    expect(dead.code).toBe(3);
    expect(JSON.parse(dead.err)).toMatchObject({
      error: "SERVER_UNREACHABLE",
      hint: expect.stringContaining("docker compose"),
    });

    expect(() => parseMcpHttpBody("event: ping\n\n", "text/event-stream")).toThrow(/Empty SSE/);
  });

  it("executes self-update command and handles client error edge cases", async () => {
    const upd = await exec(["self-update", "--check", "--source", "server"]);
    expect(upd.code).toBe(0);
    expect(JSON.parse(upd.out).status).toBe("up_to_date");

    // Verify auto-update re-exec path through runCli
    const staleScript = path.join(tmpDir, "stale-kg");
    fs.writeFileSync(staleScript, "#!/usr/bin/env node\n// stale\n");
    const freshCache = fs.mkdtempSync(path.join(os.tmpdir(), "kg-cache-"));
    try {
      let stderrOut = "";
      let reexecCalled = false;
      const reexecCode = await runCli(["frontier"], {
        stdout: () => {},
        stderr: (s) => { stderrOut += s; },
        readStdin: async () => "",
        isTty: false,
        cwd: tmpDir,
        env: { KG_URL: baseUrl, KG_CACHE_DIR: freshCache },
        scriptPath: staleScript,
        execSelf: () => {
          reexecCalled = true;
          return 7;
        },
        runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
        now: () => Date.now(),
        fetchImpl: fetch,
      });
      expect(reexecCalled).toBe(true);
      expect(reexecCode).toBe(7);
      expect(stderrOut).toContain("Updated CLI to v0.1.0");
    } finally {
      fs.rmSync(freshCache, { recursive: true, force: true });
    }

    // Exercise client error branches via mock fetchImpl
    const runWithFetch = async (args: string[], fetchImpl: typeof fetch) => {
      let out = "";
      let err = "";
      const code = await runCli(args, {
        stdout: (s) => { out += s; },
        stderr: (s) => { err += s; },
        readStdin: async () => "",
        isTty: false,
        cwd: tmpDir,
        env: { KG_URL: "http://mock.local", KG_NO_AUTO_UPDATE: "1" },
        scriptPath: path.join(tmpDir, "installed-kg"),
        execSelf: () => 0,
        runExternal: () => ({ status: 1, stdout: "", stderr: "" }),
        now: () => Date.now(),
        fetchImpl,
      });
      return { code, out, err };
    };

    // Health succeeds even when /cli/version returns 404 (older server)
    const legacyHealth = await runWithFetch(["health"], async (input) => {
      if (String(input).endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok", default_graph: "demo_app" }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });
    expect(legacyHealth.code).toBe(0);
    expect(JSON.parse(legacyHealth.out).cli).toMatchObject({
      server_version: null,
      server_sha256: null,
      in_sync: null,
    });

    // HTTP 503 on /health
    const badHealth = await runWithFetch(["health"], async () => new Response("down", { status: 503 }));
    expect(badHealth.code).toBe(1);
    expect(JSON.parse(badHealth.err).message).toContain("Health check failed (HTTP 503)");

    // HTTP 500 on /cli/version and /cli/kg.mjs
    const badVer = await runWithFetch(
      ["update", "--source", "server", "--check"],
      async () => new Response("err", { status: 500 }),
    );
    expect(badVer.code).toBe(1);
    expect(JSON.parse(badVer.err).error).toBe("UPDATE_ERROR");

    const badDl = await runWithFetch(["update", "--source", "server"], async (input) => {
      if (String(input).endsWith("/cli/version")) {
        return new Response(JSON.stringify({ version: "9.9.9", sha256: "abc" }), { status: 200 });
      }
      return new Response("fail", { status: 500 });
    });
    expect(badDl.code).toBe(1);
    expect(JSON.parse(badDl.err).message).toContain("Failed to download CLI bundle");

    // HTTP 500 and JSON-RPC error on /mcp
    const badMcpHttp = await runWithFetch(["tools"], async () => new Response("oops", { status: 500 }));
    expect(badMcpHttp.code).toBe(1);
    expect(JSON.parse(badMcpHttp.err).message).toContain("HTTP 500");

    const badMcpRpc = await runWithFetch(
      ["tools"],
      async () =>
        new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(badMcpRpc.code).toBe(1);
    expect(JSON.parse(badMcpRpc.err).message).toBe("MCP JSON-RPC error");

    // Helper for mocking single-tool MCP server responses
    const mockSingleToolFetch = (toolResult: Record<string, unknown>): typeof fetch =>
      async (_input, init) => {
        const reqBody = JSON.parse(String(init?.body)) as { method: string; id: number };
        const result =
          reqBody.method === "tools/list"
            ? { tools: [{ name: "plain_tool", description: "p", inputSchema: {} }] }
            : toolResult;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: reqBody.id, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

    // Plain-text non-JSON tool success, empty content fallback, INTERNAL_ERROR, and object-without-message error
    const plainOk = await runWithFetch(
      ["call", "plain_tool"],
      mockSingleToolFetch({ content: [{ type: "text", text: "plain-text-output" }] }),
    );
    expect(plainOk.code).toBe(0);
    expect(JSON.parse(plainOk.out)).toBe("plain-text-output");

    const emptyOk = await runWithFetch(["call", "plain_tool"], mockSingleToolFetch({}));
    expect(emptyOk.code).toBe(0);
    expect(JSON.parse(emptyOk.out)).toBeNull();

    const plainErr = await runWithFetch(
      ["call", "plain_tool"],
      mockSingleToolFetch({ isError: true, content: [{ type: "text", text: "raw failure text" }] }),
    );
    expect(plainErr.code).toBe(1);
    expect(JSON.parse(plainErr.err)).toMatchObject({ error: "TOOL_ERROR", message: "raw failure text" });

    const internalErr = await runWithFetch(
      ["call", "plain_tool"],
      mockSingleToolFetch({
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ error: "INTERNAL_ERROR", code: 500 }) }],
      }),
    );
    expect(internalErr.code).toBe(1);
    expect(JSON.parse(internalErr.err)).toMatchObject({
      error: "TOOL_ERROR",
      details: { server_code: "INTERNAL_ERROR" },
    });
  });
});
