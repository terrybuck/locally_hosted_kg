import http from "node:http";
import { GuardrailError, type GraphStore } from "@repo-graphs/core";
import { describe, expect, it, vi } from "vitest";
import { checkAdminAuth, resolveAuthConfig } from "./auth.js";
import {
  approveDecisionFromRequest,
  classifyApprovalError,
  parseDecisionApprovalRoute,
} from "./decision-approval.js";
import { createHttpRequestHandler } from "./index.js";

describe("admin decision approval HTTP endpoint", () => {
  it("parses KG_ADMIN_TOKEN and fails closed when unset", () => {
    expect(resolveAuthConfig({ KG_ADMIN_TOKEN: "  admin-secret  " })).toEqual({
      adminToken: "admin-secret",
    });
    expect(() => resolveAuthConfig({ KG_ADMIN_TOKEN: "   " })).toThrow(/KG_ADMIN_TOKEN/);

    const disabled = checkAdminAuth({ authorization: "Bearer anything" }, { token: "agent-tok" });
    expect(disabled).toEqual({
      ok: false,
      status: 403,
      headers: {},
      payload: {
        error: "ADMIN_DISABLED",
        message: "HTTP decision approval is disabled. Configure KG_ADMIN_TOKEN on the server.",
      },
    });

    const wrong = checkAdminAuth(
      { authorization: "Bearer agent-tok" },
      { token: "agent-tok", adminToken: "admin-tok" },
    );
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.status).toBe(401);

    expect(
      checkAdminAuth(
        { authorization: "Bearer admin-tok" },
        { token: "agent-tok", adminToken: "admin-tok" },
      ),
    ).toEqual({ ok: true });
  });

  it("parses and decodes decision approval routes", () => {
    expect(parseDecisionApprovalRoute("/graphs/kg_factory/decisions/dec%3A1/approve")).toEqual({
      graph: "kg_factory",
      id: "dec:1",
    });
    expect(parseDecisionApprovalRoute("/graphs/kg_factory/decisions/%E0%A4%A/approve")).toEqual({
      graph: "kg_factory",
      id: "%E0%A4%A",
    });
    expect(parseDecisionApprovalRoute("/graphs/kg_factory/backup")).toBeUndefined();
    expect(parseDecisionApprovalRoute("/graphs/kg_factory/decisions/dec:1")).toBeUndefined();
  });

  it("commits approve_decision with default actor/rationale and classifies errors", async () => {
    const commitOp = vi.fn().mockResolvedValue({
      seq: 12,
      ts: "2026-12-28T10:00:00Z",
      op: "approve_decision",
    });
    const fakeStore = { commitOp } as unknown as GraphStore;

    const res = await approveDecisionFromRequest(fakeStore, "kg_factory", "dec:1", {
      decision: "accepted",
      note: "Ship it",
    });
    expect(res).toEqual({
      graph: "kg_factory",
      seq: 12,
      ts: "2026-12-28T10:00:00Z",
      op: "approve_decision",
      id: "dec:1",
      decision: "accepted",
      actor: "human:web",
      note: "Ship it",
    });
    expect(commitOp).toHaveBeenCalledWith(
      "kg_factory",
      "human:web",
      "Ship it",
      "approve_decision",
      { id: "dec:1", decision: "accepted", note: "Ship it" },
    );

    const resNoNote = await approveDecisionFromRequest(fakeStore, "kg_factory", "dec:2", {
      decision: "deferred",
      actor: "human:terry",
    });
    expect(resNoNote.actor).toBe("human:terry");
    expect(resNoNote.note).toBeUndefined();

    expect(classifyApprovalError(new GuardrailError("NOT_FOUND", "missing")).status).toBe(404);
    expect(
      classifyApprovalError(new GuardrailError("DECISION_ALREADY_SUPERSEDED", "old")).status,
    ).toBe(409);
    expect(classifyApprovalError(new SyntaxError("bad json")).status).toBe(400);
  });

  it("enforces admin auth, method checks, and end-to-end HTTP dispatch", async () => {
    const commitOp = vi.fn().mockResolvedValue({
      seq: 19,
      ts: "2026-12-28T10:05:00Z",
      op: "approve_decision",
    });
    const fakeStore = { commitOp } as unknown as GraphStore;

    const server = http.createServer(
      createHttpRequestHandler(fakeStore, {
        defaultGraph: "repo_graphs",
        enableDecisionApprovalTool: false,
        authConfig: { token: "agent-secret", adminToken: "human-admin-secret" },
      }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const url = `http://127.0.0.1:${port}/graphs/kg_factory/decisions/${encodeURIComponent("dec:1")}/approve`;

    try {
      const agentAttempt = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: "Bearer agent-secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "accepted" }),
      });
      expect(agentAttempt.status).toBe(401);

      const getAttempt = await fetch(url, {
        method: "GET",
        headers: { Authorization: "Bearer human-admin-secret" },
      });
      expect(getAttempt.status).toBe(405);

      const badBody = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: "Bearer human-admin-secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "invalid" }),
      });
      expect(badBody.status).toBe(400);

      const okRes = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: "Bearer human-admin-secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ decision: "accepted", actor: "human:terry", note: "Approved" }),
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({
        graph: "kg_factory",
        seq: 19,
        id: "dec:1",
        decision: "accepted",
        actor: "human:terry",
        note: "Approved",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
