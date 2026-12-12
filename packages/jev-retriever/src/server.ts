import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { JevRetrieverService, type RetrieverConfig } from "./selector.js";

const RetrieveBodySchema = z.object({
  graph: z.string().min(1).max(120).optional(),
  query: z.string().min(1).max(2000),
  max_nodes: z.number().int().min(1).max(50).optional(),
  recent: z.string().max(4000).optional(),
});

const VALID_BACKENDS = new Set<RetrieverConfig["backend"]>([
  "typesafe-jev",
  "gemini",
  "openai-compatible",
  "none",
]);

function parseBackendName(raw: string | undefined): RetrieverConfig["backend"] {
  const lowered = (raw ?? "none").toLowerCase() as RetrieverConfig["backend"];
  return VALID_BACKENDS.has(lowered) ? lowered : "none";
}

function readConfig(env: NodeJS.ProcessEnv): RetrieverConfig {
  return {
    kgUrl: env.KG_MCP_URL ?? "http://127.0.0.1:8787",
    kgToken: env.KG_API_TOKEN || env.KG_TOKEN || undefined,
    defaultGraph: env.DEFAULT_GRAPH ?? "repo_graphs",
    backend: parseBackendName(env.JEV_BACKEND),
    backendUrl: env.JEV_BACKEND_URL || undefined,
    apiKey: env.JEV_API_KEY || undefined,
    model: env.JEV_MODEL || undefined,
    timeoutMs: Number(env.JEV_TIMEOUT_MS ?? 4000),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const config = readConfig(process.env);
const service = new JevRetrieverService(config);
const host = process.env.JEV_HOST ?? "127.0.0.1";
const port = Number(process.env.JEV_PORT ?? 8788);

const server = createServer(async (req, res) => {
  const url = req.url ?? "/";
  if (req.method === "GET" && url === "/health") {
    sendJson(res, 200, { status: "ok", backend: config.backend, kg_url: config.kgUrl });
    return;
  }
  if (req.method === "POST" && url === "/retrieve") {
    try {
      const raw = await readBody(req);
      const parsed = RetrieveBodySchema.parse(JSON.parse(raw));
      const result = await service.retrieve(parsed);
      sendJson(res, 200, result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: "BAD_REQUEST", message });
    }
    return;
  }
  sendJson(res, 404, { error: "NOT_FOUND" });
});

server.listen(port, host, () => {
  process.stdout.write(`[jev-retriever] listening on http://${host}:${port} (backend=${config.backend})\n`);
});
