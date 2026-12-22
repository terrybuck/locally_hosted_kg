import { describe, expect, it } from "vitest";
import { runCli } from "./run.js";
import type { CliIo } from "./types.js";

function makeIo(fetchImpl: typeof fetch, env: NodeJS.ProcessEnv = {}): {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const io: CliIo = {
    env: { KG_NO_AUTO_UPDATE: "1", KG_NO_AUTO_BACKUP: "1", ...env },
    isTty: false,
    cwd: process.cwd(),
    scriptPath: "/fake/kg.mjs",
    stdout: (s) => { out += s; },
    stderr: (s) => { err += s; },
    readStdin: async () => "",
    fetchImpl,
    execSelf: () => 0,
    runExternal: () => ({ status: 0, stdout: "", stderr: "" }),
    now: () => 1700000000000,
  };
  return { io, stdout: () => out, stderr: () => err };
}

describe("kg relevant command", () => {
  it("rejects empty query with usage error", async () => {
    const { io, stderr } = makeIo(async () => {
      throw new Error("should not fetch");
    });
    const code = await runCli(["relevant"], io);
    expect(code).toBe(2);
    expect(stderr()).toContain("Usage: kg relevant");
  });

  it("queries Jev sidecar when running", async () => {
    let seenBody: Record<string, unknown> = {};
    const { io, stdout } = makeIo(
      async (input, init) => {
        expect(String(input)).toBe("http://127.0.0.1:9999/retrieve");
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ mode: "jev_sidecar", confidence: "high", node_ids: ["act:1"] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      { KG_JEV_URL: "http://127.0.0.1:9999/" },
    );
    const code = await runCli(
      ["relevant", "auth flow", "--graph", "demo", "--max-nodes", "5", "--recent", "edited auth.ts"],
      io,
    );
    expect(code).toBe(0);
    expect(seenBody).toEqual({ graph: "demo", query: "auth flow", max_nodes: 5, recent: "edited auth.ts" });
    const parsed = JSON.parse(stdout()) as { mode: string; node_ids: string[] };
    expect(parsed.mode).toBe("jev_sidecar");
    expect(parsed.node_ids).toEqual(["act:1"]);
  });

  it("falls back deterministically to search_nodes and get_frontier when Jev sidecar is stopped", async () => {
    const { io, stdout } = makeIo(async (input, init) => {
      const url = String(input);
      if (url.includes(":8788/retrieve")) throw new Error("ECONNREFUSED");
      const body = JSON.parse(String(init?.body)) as { params: { name: string } };
      const data =
        body.params.name === "search_nodes"
          ? { nodes: [{ id: "act:1" }] }
          : { ready: [{ id: "act:1" }] };
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: JSON.stringify(data) }] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const code = await runCli(["relevant", "auth flow"], io);
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout()) as { mode: string; search: { nodes: Array<{ id: string }> } };
    expect(parsed.mode).toBe("deterministic_fallback");
    expect(parsed.search.nodes[0].id).toBe("act:1");
  });
});
