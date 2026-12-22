import { describe, expect, it, vi } from "vitest";
import type { GraphBackupPayload } from "./graph-sync.js";
import {
  classifyRemoteEvents,
  parseRepoBackupMappings,
  resolvePrBackupConfig,
  runPrBackupPass,
  type PrBackupConfig,
} from "./github-pr-backup.js";

function makeBackup(graph: string, lines: string[]): GraphBackupPayload {
  const events_jsonl = lines.length > 0 ? lines.join("\n") + "\n" : "";
  return {
    graph,
    last_seq: lines.length,
    events_sha256: "abc123",
    events_jsonl,
    snapshot: {
      graph,
      last_seq: lines.length,
      generated_at: "2026-06-15T02:00:00.000Z",
      counts: { nodes: 2, edges: 1 },
      nodes: [],
      edges: [],
    },
  };
}

function jsonResp(status: number, body: unknown): Response {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

describe("github-pr-backup config & diff classification", () => {
  it("parses KG_BACKUP_REPOS mappings with optional custom paths and validates errors", () => {
    expect(parseRepoBackupMappings(undefined)).toEqual([]);
    expect(parseRepoBackupMappings("   ")).toEqual([]);
    expect(
      parseRepoBackupMappings("repo_graphs=octo/kg, my_app = octo/app:/custom/.kg/\ncli=octo/cli"),
    ).toEqual([
      { graph: "repo_graphs", owner: "octo", repo: "kg", kgPath: ".kg" },
      { graph: "my_app", owner: "octo", repo: "app", kgPath: "custom/.kg" },
      { graph: "cli", owner: "octo", repo: "cli", kgPath: ".kg" },
    ]);

    expect(() => parseRepoBackupMappings("no_equals")).toThrow(/Invalid KG_BACKUP_REPOS entry/);
    expect(() => parseRepoBackupMappings("=octo/kg")).toThrow(/Invalid KG_BACKUP_REPOS entry/);
    expect(() => parseRepoBackupMappings("g=")).toThrow(/Invalid KG_BACKUP_REPOS entry/);
    expect(() => parseRepoBackupMappings("bad name!=octo/kg")).toThrow();
    expect(() => parseRepoBackupMappings("g=onlyowner")).toThrow(/expected owner\/repo/);
    expect(() => parseRepoBackupMappings("g=a/b/c")).toThrow(/expected owner\/repo/);
    expect(() => parseRepoBackupMappings("g=octo/kg:../escape")).toThrow(/Invalid backup path/);
    expect(() => parseRepoBackupMappings("g=octo/kg:/")).toThrow(/Invalid backup path/);
  });

  it("resolves PR backup config with defaults and fallbacks", () => {
    expect(() => resolvePrBackupConfig({})).toThrow(/KG_BACKUP_GITHUB_TOKEN/);
    expect(() => resolvePrBackupConfig({ KG_BACKUP_GITHUB_TOKEN: "tok" })).toThrow(/KG_BACKUP_REPOS/);

    const cfg = resolvePrBackupConfig({
      GITHUB_TOKEN: "gh-tok",
      KG_BACKUP_REPOS: "demo=octo/demo",
      KG_API_TOKEN: "kg-tok",
      KG_URL: "http://127.0.0.1:8787/",
      KG_BACKUP_GITHUB_API_URL: "https://gh.example/api/v3/",
      KG_BACKUP_BRANCH_PREFIX: "auto-kg/",
    });
    expect(cfg).toEqual({
      kgUrl: "http://127.0.0.1:8787",
      kgToken: "kg-tok",
      githubToken: "gh-tok",
      githubApiUrl: "https://gh.example/api/v3",
      branchPrefix: "auto-kg/",
      mappings: [{ graph: "demo", owner: "octo", repo: "demo", kgPath: ".kg" }],
    });

    const def = resolvePrBackupConfig({
      KG_BACKUP_GITHUB_TOKEN: "gh-tok",
      KG_BACKUP_REPOS: "demo=octo/demo",
    });
    expect(def.kgUrl).toBe("http://kg-mcp:8787");
    expect(def.kgToken).toBeUndefined();
    expect(def.githubApiUrl).toBe("https://api.github.com");
    expect(def.branchPrefix).toBe("kg-backup/");
  });

  it("classifies remote vs server events safely", () => {
    expect(classifyRemoteEvents(null, '{"seq":1}\n', null, 1)).toBe("server_ahead");
    expect(classifyRemoteEvents('{"seq":1}\n', '{"seq":1}\n', 1, 1)).toBe("up_to_date");
    expect(classifyRemoteEvents('{"seq":1}\n', '{"seq":1}\n', 0, 1)).toBe("server_ahead");
    expect(classifyRemoteEvents('{"seq":1}\n', '{"seq":1}\n', null, 1)).toBe("server_ahead");
    expect(classifyRemoteEvents('{"seq":1}\n', '{"seq":1}\n{"seq":2}\n', 1, 2)).toBe("server_ahead");
    expect(classifyRemoteEvents('{"seq":1}\n{"seq":2}\n', '{"seq":1}\n', 2, 1)).toBe("conflict");
    expect(classifyRemoteEvents('{"seq":1,"a":1}\n', '{"seq":1,"a":2}\n', 1, 1)).toBe("conflict");
  });
});

type MockRoute = [
  (method: string, url: string) => boolean,
  (method: string, url: string, init?: RequestInit) => Response,
];

function createMockFetch(
  routes: MockRoute[],
  calls?: Array<{ method: string; url: string; body?: unknown }>,
): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls?.push({ method, url, body });
    for (const [match, handle] of routes) {
      if (match(method, url)) {
        return handle(method, url, init);
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as unknown as typeof fetch;
}

describe("github-pr-backup end-to-end mocked passes", () => {
  const baseCfg: PrBackupConfig = {
    kgUrl: "http://kg-mcp:8787",
    kgToken: "secret-kg",
    githubToken: "secret-gh",
    githubApiUrl: "https://api.github.com",
    branchPrefix: "kg-backup/",
    mappings: [{ graph: "demo", owner: "octo", repo: "demo", kgPath: ".kg" }],
  };

  it("creates a new branch and PR when local KG is ahead and no PR exists", async () => {
    const backup = makeBackup("demo", ['{"seq":1}', '{"seq":2}']);
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    const mockFetch = createMockFetch(
      [
        [
          (_m, u) => u === "http://kg-mcp:8787/graphs/demo/backup",
          (_m, _u, init) => {
            expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer secret-kg");
            return jsonResp(200, backup);
          },
        ],
        [(_m, u) => u === "https://api.github.com/repos/octo/demo", () => jsonResp(200, { default_branch: "main" })],
        [(_m, u) => u.includes("/pulls?state=open"), () => jsonResp(200, [])],
        [
          (_m, u) => u.includes("/contents/.kg/events.jsonl"),
          () => jsonResp(200, { content: b64('{"seq":1}\n'), encoding: "base64" }),
        ],
        [(_m, u) => u.includes("/contents/.kg/snapshot.json"), () => jsonResp(404, { message: "Not Found" })],
        [(_m, u) => u.endsWith("/git/ref/heads/main"), () => jsonResp(200, { object: { sha: "main-sha" } })],
        [(_m, u) => u.endsWith("/git/commits/main-sha"), () => jsonResp(200, { tree: { sha: "base-tree-sha" } })],
        [(m, u) => m === "POST" && u.endsWith("/git/blobs"), () => jsonResp(201, { sha: `blob-${calls.length}` })],
        [(m, u) => m === "POST" && u.endsWith("/git/trees"), () => jsonResp(201, { sha: "new-tree-sha" })],
        [(m, u) => m === "POST" && u.endsWith("/git/commits"), () => jsonResp(201, { sha: "new-commit-sha" })],
        [(_m, u) => u.endsWith("/git/ref/heads/kg-backup%2Fdemo"), () => jsonResp(404, { message: "Not Found" })],
        [(m, u) => m === "POST" && u.endsWith("/git/refs"), () => jsonResp(201, { ref: "refs/heads/kg-backup/demo" })],
        [
          (m, u) => m === "POST" && u.endsWith("/pulls"),
          () => jsonResp(201, { number: 42, html_url: "https://github.com/octo/demo/pull/42" }),
        ],
      ],
      calls,
    );

    const summary = await runPrBackupPass(baseCfg, {
      fetchImpl: mockFetch,
      now: () => new Date("2026-06-15T02:00:00.000Z"),
    });

    expect(summary).toEqual({
      ran_at: "2026-06-15T02:00:00.000Z",
      total: 1,
      created: 1,
      updated: 0,
      up_to_date: 0,
      conflicts: 0,
      errors: 0,
      results: [
        {
          graph: "demo",
          repo: "octo/demo",
          branch: "kg-backup/demo",
          status: "pr_created",
          last_seq: 2,
          pr_number: 42,
          pr_url: "https://github.com/octo/demo/pull/42",
        },
      ],
    });
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/git/refs"))).toBe(true);
    const prCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/pulls"));
    expect(prCall?.body).toMatchObject({
      head: "kg-backup/demo",
      base: "main",
      title: "chore(kg): backup demo (seq 2)",
    });
  });

  it("updates an existing branch and open PR when local KG has newer events", async () => {
    const backup = makeBackup("demo", ['{"seq":1}', '{"seq":2}', '{"seq":3}']);
    let patchedRef = false;

    const mockFetch = createMockFetch([
      [(_m, u) => u.endsWith("/graphs/demo/backup"), () => jsonResp(200, backup)],
      [(_m, u) => u.endsWith("/repos/octo/demo"), () => jsonResp(200, { default_branch: "main" })],
      [
        (_m, u) => u.includes("/pulls?state=open"),
        () =>
          jsonResp(200, [
            {
              number: 42,
              html_url: "https://github.com/octo/demo/pull/42",
              head: { sha: "old-pr-sha", ref: "kg-backup/demo" },
            },
          ]),
      ],
      [
        (_m, u) => u.includes("/contents/.kg/events.jsonl"),
        () => jsonResp(200, { content: b64('{"seq":1}\n{"seq":2}\n'), encoding: "base64" }),
      ],
      [
        (_m, u) => u.includes("/contents/.kg/snapshot.json"),
        () => jsonResp(200, { content: b64("{bad-json"), encoding: "base64" }),
      ],
      [(_m, u) => u.endsWith("/git/ref/heads/main"), () => jsonResp(200, { object: { sha: "main-sha" } })],
      [(_m, u) => u.endsWith("/git/commits/main-sha"), () => jsonResp(200, { tree: { sha: "base-tree-sha" } })],
      [(m, u) => m === "POST" && u.endsWith("/git/blobs"), () => jsonResp(201, { sha: "blob-sha" })],
      [(m, u) => m === "POST" && u.endsWith("/git/trees"), () => jsonResp(201, { sha: "tree-sha" })],
      [(m, u) => m === "POST" && u.endsWith("/git/commits"), () => jsonResp(201, { sha: "commit-sha" })],
      [
        (m, u) => m === "GET" && u.endsWith("/git/ref/heads/kg-backup%2Fdemo"),
        () => jsonResp(200, { object: { sha: "old-pr-sha" } }),
      ],
      [
        (m, u) => m === "PATCH" && u.endsWith("/git/refs/heads/kg-backup%2Fdemo"),
        () => {
          patchedRef = true;
          return jsonResp(200, { object: { sha: "commit-sha" } });
        },
      ],
      [
        (m, u) => m === "PATCH" && u.endsWith("/pulls/42"),
        () => jsonResp(200, { number: 42, html_url: "https://github.com/octo/demo/pull/42" }),
      ],
    ]);

    const summary = await runPrBackupPass(baseCfg, { fetchImpl: mockFetch });
    expect(patchedRef).toBe(true);
    expect(summary.updated).toBe(1);
    expect(summary.results[0]).toMatchObject({
      status: "pr_updated",
      last_seq: 3,
      pr_number: 42,
    });
  });

  it("skips up_to_date repos, skips conflicts, and isolates per-repo errors", async () => {
    const cfg: PrBackupConfig = {
      ...baseCfg,
      kgToken: undefined,
      mappings: [
        { graph: "fresh", owner: "octo", repo: "fresh", kgPath: ".kg" },
        { graph: "fresh_pr", owner: "octo", repo: "fresh_pr", kgPath: ".kg" },
        { graph: "conflict", owner: "octo", repo: "conflict", kgPath: ".kg" },
        { graph: "missing_repo", owner: "octo", repo: "missing_repo", kgPath: ".kg" },
        { graph: "kg_fail", owner: "octo", repo: "kg_fail", kgPath: ".kg" },
        { graph: "gh_fail", owner: "octo", repo: "gh_fail", kgPath: ".kg" },
        { graph: "str_fail", owner: "octo", repo: "str_fail", kgPath: ".kg" },
      ],
    };

    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("str_fail")) throw "non-error boom";
      if (url.endsWith("/graphs/kg_fail/backup")) return jsonResp(500, { error: "boom" });
      if (url.endsWith("/backup")) {
        const g = url.split("/graphs/")[1].split("/")[0];
        return jsonResp(200, makeBackup(g, ['{"seq":1}']));
      }
      if (url.endsWith("/repos/octo/missing_repo")) return jsonResp(404, { message: "Not Found" });
      if (url.endsWith("/repos/octo/gh_fail")) return new Response("Forbidden", { status: 403 });
      if (/\/repos\/octo\/[^/]+$/.test(url)) return jsonResp(200, { default_branch: "main" });
      if (url.includes("/repos/octo/fresh_pr/pulls")) {
        return jsonResp(200, [
          { number: 9, html_url: "https://github.com/octo/fresh_pr/pull/9", head: { sha: "x", ref: "kg-backup/fresh_pr" } },
        ]);
      }
      if (url.includes("/pulls?state=open")) return jsonResp(200, []);
      if (url.includes("/repos/octo/conflict/contents/.kg/events.jsonl")) {
        return jsonResp(200, { content: b64('{"seq":1}\n{"seq":2}\n'), encoding: "base64" });
      }
      if (url.includes("/contents/.kg/events.jsonl")) {
        return jsonResp(200, { content: b64('{"seq":1}\n'), encoding: "base64" });
      }
      if (url.includes("/contents/.kg/snapshot.json")) {
        return jsonResp(200, { content: b64(JSON.stringify({ last_seq: 1 })), encoding: "base64" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const summary = await runPrBackupPass(cfg, { fetchImpl: mockFetch });
    expect(summary.total).toBe(7);
    expect(summary.up_to_date).toBe(2);
    expect(summary.conflicts).toBe(1);
    expect(summary.errors).toBe(4);

    const byGraph = Object.fromEntries(summary.results.map((r) => [r.graph, r]));
    expect(byGraph.fresh.status).toBe("up_to_date");
    expect(byGraph.fresh.pr_number).toBeUndefined();
    expect(byGraph.fresh_pr).toMatchObject({ status: "up_to_date", pr_number: 9 });
    expect(byGraph.conflict.status).toBe("skipped_conflict");
    expect(byGraph.missing_repo.message).toContain("not found");
    expect(byGraph.kg_fail.message).toContain("500");
    expect(byGraph.gh_fail.message).toContain("403");
    expect(byGraph.str_fail.message).toBe("non-error boom");
  });

  it("falls back to git blob API when Contents API omits content for >1 MB files", async () => {
    const mockFetch = createMockFetch([
      [(_m, u) => u.endsWith("/graphs/demo/backup"), () => jsonResp(200, makeBackup("demo", ['{"seq":1}']))],
      [(_m, u) => u.endsWith("/repos/octo/demo"), () => jsonResp(200, { default_branch: "main" })],
      [(_m, u) => u.includes("/pulls?state=open"), () => jsonResp(200, [])],
      [(_m, u) => u.includes("/contents/.kg/events.jsonl"), () => jsonResp(200, { content: "", sha: "large-ev-sha" })],
      [(_m, u) => u.endsWith("/git/blobs/large-ev-sha"), () => jsonResp(200, { content: b64('{"seq":1}\n') })],
      [(_m, u) => u.includes("/contents/.kg/snapshot.json"), () => jsonResp(200, { content: "", sha: "large-sn-sha" })],
      [(_m, u) => u.endsWith("/git/blobs/large-sn-sha"), () => jsonResp(200, { content: b64(JSON.stringify({ last_seq: 1 })) })],
    ]);

    const summary = await runPrBackupPass(baseCfg, { fetchImpl: mockFetch });
    expect(summary.up_to_date).toBe(1);
    expect(summary.errors).toBe(0);
  });
});
