import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { GraphNameSchema, type GraphStore } from "@repo-graphs/core";
import { registerReadTools } from "./read-tools.js";
import { registerWriteTools } from "./write-tools.js";

export interface McpToolOptions {
  defaultGraph: string;
  enableDecisionApprovalTool?: boolean;
}

export function createKgMcpServer(store: GraphStore, opts: McpToolOptions): McpServer {
  const server = new McpServer({
    name: "repo-graphs-mcp",
    version: "0.2.0",
  });

  const graphParam = GraphNameSchema.default(opts.defaultGraph).describe(
    `Named project graph (default: "${opts.defaultGraph}")`,
  );

  registerReadTools(server, store, graphParam);
  registerWriteTools(server, store, graphParam, opts.enableDecisionApprovalTool);
  return server;
}
