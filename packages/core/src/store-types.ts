import type { QueryParams } from "falkordb/dist/src/types/query-options.js";
import type { EdgeType, NodeLabel } from "./schema.js";

export interface NodeInfo {
  id: string;
  label: NodeLabel;
  props: Record<string, unknown>;
}

export interface StoreQueryContext {
  queryRows(
    graph: string,
    cypher: string,
    params?: QueryParams,
    readOnly?: boolean,
  ): Promise<Array<Record<string, unknown>>>;
}

export interface StoreValidationContext extends StoreQueryContext {
  getNodeInfo(graph: string, id: string): Promise<NodeInfo | null>;
  assertNoCycle(graph: string, src: string, dst: string, relation: EdgeType): Promise<void>;
}
