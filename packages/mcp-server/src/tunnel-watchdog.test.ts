import { describe, expect, it, vi } from "vitest";
import type { HttpAuditEvent } from "./audit-log.js";
import {
  buildDiscordPayload,
  createTunnelWatchdog,
  detectFastPathSignals,
  isAssessmentFlagged,
  parseTunnelAssessment,
  resolveWatchdogConfig,
  summarizeTrafficWindow,
  type WatchdogAlert,
  type WatchdogConfig,
} from "./tunnel-watchdog.js";

function makeEvent(overrides: Partial<HttpAuditEvent> = {}): HttpAuditEvent {
  return {
    ts: "2026-12-09T12:00:00.000Z",
    via_tunnel: true,
    client_ip: "203.0.113.10",
    cf_country: "US",
    cf_ray: "8abc-IAD",
    method: "POST",
    pathname: "/mcp",
    auth: "ok",
    status: 200,
    req_bytes: 256,
    res_bytes: 512,
    duration_ms: 12,
    mcp_method: "tools/call",
    mcp_tool: "brief",
    mcp_actor: "agent:antigravity",
    ...overrides,
  };
}

function makeConfig(overrides: Partial<WatchdogConfig> = {}): WatchdogConfig {
  return {
    typesafeApiKey: "ts-test-key",
    typesafeApiUrl: "https://api.typesafe.ai/v1/systemone",
    jevModel: "jev-latest",
    discordWebhookUrl: "https://discord.com/api/webhooks/test/token",
    intervalMs: 60_000,
    noulThreshold: 0.65,
    scoreThreshold: 1.5,
    tunnelOnly: true,
    maxEventsPerWindow: 200,
    unauthBurstThreshold: 5,
    largeResponseBytes: 2 * 1024 * 1024,
    ...overrides,
  };
}

describe("tunnel-watchdog", () => {
  it("resolves config only when TYPESAFE_API_KEY is set and not disabled", () => {
    expect(resolveWatchdogConfig({})).toBeUndefined();
    expect(
      resolveWatchdogConfig({ TYPESAFE_API_KEY: "k", KG_WATCHDOG_ENABLED: "false" }),
    ).toBeUndefined();

    const cfg = resolveWatchdogConfig({
      TYPESAFE_API_KEY: "k-123",
      DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/2",
      KG_WATCHDOG_INTERVAL_MS: "15000",
      KG_WATCHDOG_TUNNEL_ONLY: "false",
    });
    expect(cfg).toMatchObject({
      typesafeApiKey: "k-123",
      discordWebhookUrl: "https://discord.com/api/webhooks/1/2",
      intervalMs: 15_000,
      tunnelOnly: false,
    });
  });

  it("summarizes traffic windows and detects deterministic fast-path signals", () => {
    const events: HttpAuditEvent[] = [
      ...Array.from({ length: 5 }, (_, i) =>
        makeEvent({
          pathname: "/mcp",
          auth: "unauthorized",
          status: 401,
          client_ip: `198.51.100.${i}`,
        }),
      ),
      makeEvent({ pathname: "/.env", status: 404, auth: "ok" }),
      makeEvent({ pathname: "/wp-admin", status: 404, auth: "ok" }),
      makeEvent({ pathname: "/admin", status: 404, auth: "ok" }),
      makeEvent({ pathname: "/graphs/main/backup", status: 200, res_bytes: 3 * 1024 * 1024 }),
      makeEvent({ pathname: "/mcp", status: 413 }),
    ];

    const summary = summarizeTrafficWindow(events);
    expect(summary.total_requests).toBe(10);
    expect(summary.unauthorized_count).toBe(5);
    expect(summary.not_found_count).toBe(3);
    expect(summary.payload_too_large_count).toBe(1);

    const signals = detectFastPathSignals(summary, makeConfig());
    expect(signals).toEqual(
      expect.arrayContaining([
        "unauth_burst:5",
        "oversized_payload:1",
        expect.stringMatching(/^large_outbound_bytes:/),
        "not_found_probe:3",
      ]),
    );
  });

  it("falls back to defaults for blank or invalid settings and omits a blank webhook", () => {
    const defaults = resolveWatchdogConfig({ TYPESAFE_API_KEY: " k " });
    expect(defaults).toEqual({
      typesafeApiKey: "k",
      typesafeApiUrl: "https://api.typesafe.ai/v1/systemone",
      jevModel: "jev-latest",
      intervalMs: 60_000,
      noulThreshold: 0.65,
      scoreThreshold: 1.5,
      tunnelOnly: true,
      maxEventsPerWindow: 200,
      unauthBurstThreshold: 5,
      largeResponseBytes: 2 * 1024 * 1024,
    });
    const blank = resolveWatchdogConfig({
      TYPESAFE_API_KEY: "k",
      TYPESAFE_API_URL: " ",
      JEV_MODEL: " ",
      DISCORD_WEBHOOK_URL: " ",
      KG_WATCHDOG_INTERVAL_MS: "10",
    });
    expect(blank).toEqual(defaults);
    expect(Object.keys(blank ?? {})).not.toContain("discordWebhookUrl");
    expect(resolveWatchdogConfig({ TYPESAFE_API_KEY: "  " })).toBeUndefined();
    expect(
      resolveWatchdogConfig({ TYPESAFE_API_KEY: "k", TYPESAFE_API_URL: " https://x ", JEV_MODEL: " m " }),
    ).toMatchObject({ typesafeApiUrl: "https://x", jevModel: "m" });
  });

  it("keeps exactly the notable events", () => {
    const notable = [
      makeEvent({ status: 400 }),
      makeEvent({ auth: "unauthorized" }),
      makeEvent({ res_bytes: 1000 }),
      makeEvent({ pathname: "/graphs/main/backup" }),
      makeEvent({ pathname: "/graphs/main/restore" }),
      makeEvent({ mcp_tool: "cypher_read" }),
    ];
    const ordinary = [makeEvent({ status: 399 }), makeEvent({ res_bytes: 999 }), makeEvent({ pathname: "/backup/x" })];
    expect(summarizeTrafficWindow([...ordinary, ...notable], 1000).notable_events).toEqual(notable);
    expect(summarizeTrafficWindow(ordinary, 1000).notable_events).toEqual(ordinary);
    const burst = Array.from({ length: 30 }, () => makeEvent({ status: 500 }));
    expect(summarizeTrafficWindow(burst).notable_events).toHaveLength(25);
  });

  it("counts each traffic dimension once per event", () => {
    const summary = summarizeTrafficWindow([
      makeEvent({ auth: "unauthorized", status: 401 }),
      makeEvent({ auth: "ok", status: 401, via_tunnel: false }),
      makeEvent({ auth: "unauthorized", status: 404, cf_country: undefined, mcp_tool: undefined, mcp_actor: undefined }),
      makeEvent({ status: 413 }),
    ]);
    expect(summary).toMatchObject({
      tunnel_requests: 3,
      total_req_bytes: 4 * 256,
      total_res_bytes: 4 * 512,
      unauthorized_count: 3,
      not_found_count: 1,
      payload_too_large_count: 1,
      by_status: { "401": 2, "404": 1, "413": 1 },
      by_pathname: { "/mcp": 4 },
      by_country: { US: 3 },
      by_ip: { "203.0.113.10": 4 },
      by_mcp_tool: { brief: 3 },
      by_mcp_actor: { "agent:antigravity": 3 },
    });
  });

  it("parses Jev System One assessment and applies flagging thresholds", () => {
    const clean = parseTunnelAssessment({
      answers: {
        recon_or_probing: { noul: 0.05 },
        data_exfiltration_risk: { noul: 0.02 },
        anomalous_mcp_usage: { noul: 0.04 },
        severity: { score: 0.1, confidence: 0.95 },
        primary_category: { choice: "none", confidence: 0.96 },
      },
    });
    expect(isAssessmentFlagged(clean, makeConfig())).toBe(false);

    const exfil = parseTunnelAssessment({
      answers: {
        recon_or_probing: { noul: 0.1 },
        data_exfiltration_risk: { noul: 0.88 },
        anomalous_mcp_usage: { noul: 0.3 },
        severity: { score: 2.4, confidence: 0.91 },
        primary_category: { choice: "data_exfiltration", confidence: 0.89 },
      },
    });
    expect(isAssessmentFlagged(exfil, makeConfig())).toBe(true);
  });

  it("skips local loopback health checks when tunnelOnly is true", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const watchdog = createTunnelWatchdog(makeConfig({ tunnelOnly: true }), {
      fetchFn: fetchMock,
    });

    const accepted = watchdog.ingest(
      makeEvent({
        via_tunnel: false,
        client_ip: "127.0.0.1",
        pathname: "/health",
        method: "GET",
      }),
    );
    expect(accepted).toBe(false);
    expect(watchdog.pendingCount()).toBe(0);

    const alert = await watchdog.flush();
    expect(alert).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls Jev and sends Discord webhook when traffic is flagged", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("typesafe.ai")) {
        return new Response(
          JSON.stringify({
            answers: {
              recon_or_probing: { noul: 0.92 },
              data_exfiltration_risk: { noul: 0.1 },
              anomalous_mcp_usage: { noul: 0.2 },
              severity: { score: 2.2, confidence: 0.9 },
              primary_category: { choice: "recon_or_probing", confidence: 0.91 },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(null, { status: 204 });
    });

    const alerts: WatchdogAlert[] = [];
    const watchdog = createTunnelWatchdog(makeConfig(), {
      fetchFn: fetchMock,
      onAlert: (a) => alerts.push(a),
    });

    watchdog.ingest(makeEvent({ pathname: "/.env", status: 404, auth: "unauthorized" }));
    const alert = await watchdog.flush();

    expect(alert?.assessment?.primary_category).toBe("recon_or_probing");
    expect(alerts).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("typesafe.ai");
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain("discord.com");

    const discordPayload = buildDiscordPayload(alerts[0]!);
    expect(JSON.stringify(discordPayload)).toContain("[HIGH] KG Cloudflare Tunnel Traffic Alert");
  });

  it("fails safe with a deterministic Discord alert if Jev API is unreachable", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("typesafe.ai")) {
        return new Response("upstream error", { status: 503 });
      }
      return new Response(null, { status: 204 });
    });

    const onError = vi.fn();
    const watchdog = createTunnelWatchdog(makeConfig({ unauthBurstThreshold: 2 }), {
      fetchFn: fetchMock,
      onError,
    });

    watchdog.ingest(makeEvent({ status: 401, auth: "unauthorized" }));
    watchdog.ingest(makeEvent({ status: 401, auth: "unauthorized" }));

    const alert = await watchdog.flush();
    expect(alert?.assessment).toBeUndefined();
    expect(alert?.jevError).toContain("503");
    expect(alert?.fastPathSignals).toContain("unauth_burst:2");
    expect(onError).toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
