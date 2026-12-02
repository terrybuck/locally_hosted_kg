import { GuardrailError, type GraphEvent, type GraphEventOp, type GraphStore } from "@repo-graphs/core";

export function ok(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function fail(err: unknown) {
  const payload =
    err instanceof GuardrailError
      ? { error: err.code, message: err.message }
      : { error: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) };
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

export function wrapTool<Args>(fn: (args: Args) => Promise<unknown>) {
  return async (args: Args) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return fail(err);
    }
  };
}

export function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

export async function commitAndSummarize(
  store: GraphStore,
  op: GraphEventOp,
  args: { graph: string; actor: string; rationale: string } & Record<string, unknown>,
  extraResult: (ev: GraphEvent, payload: Record<string, unknown>) => Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { graph, actor, rationale, ...rest } = args;
  const cleanPayload = stripUndefined(rest);
  const ev = await store.commitOp(graph, actor, rationale, op, cleanPayload);
  return { seq: ev.seq, ts: ev.ts, op: ev.op, ...extraResult(ev, cleanPayload) };
}
