# Exposing Your Local KG Safely via Cloudflare Tunnel

Run your Knowledge Graph on your local PC (keeping your local Windows tray, `.kg/` watcher, FalkorDB Browser UI on `127.0.0.1:3000`, and host-only `npm run approve` untouched) while letting **remote/cloud AI sessions** read and write to it over HTTPS.

## Security Model

- **Zero open router ports:** `cloudflared` makes an outbound-only connection to Cloudflare's edge.
- **Network-isolated FalkorDB:** `falkordb` runs on the `backend` Docker network (bound strictly to `127.0.0.1:6379` and `127.0.0.1:3000`), while `cloudflared` runs ONLY on the separate `tunnel` network. `cloudflared` has no network route to FalkorDB — only `kg-mcp:8787` is reachable through the tunnel.
- **Fail-closed Bearer auth (`KG_API_TOKEN`):** `docker-compose.cloudflare.yml` sets `KG_REQUIRE_AUTH=true` and requires a non-empty, non-whitespace `KG_API_TOKEN`. All `/mcp`, `/graphs/*`, and `/cli/*` endpoints require `Authorization: Bearer <token>` (compared in constant time via SHA-256 + `crypto.timingSafeEqual`). Unauthenticated `GET /health` returns only minimal liveness (`{"status":"ok","auth_required":true}`) without disclosing graph names or counts.
- **Client credential scoping:** `kg` disables automatic redirects (`redirect: "manual"`) so credentials can never leak across cross-origin redirects, and never sends `KG_TOKEN` / `CF-Access-*` headers or runs auto-update against untrusted URLs declared in a repo's `.kg/config.json`.
- **Human-gated guardrails stay enforced:** `ENABLE_MCP_DECISION_APPROVAL` remains `false`, `cypher_read` remains read-only, hard deletes are forbidden, and force-restore/clear remain host-CLI-only.
- **Optional edge defense-in-depth:** Add a Cloudflare Access Service Token policy so unauthenticated requests are rejected at Cloudflare's edge before ever reaching your PC.

---

## Step 1 — Generate an API Token & Create `.env`

In your local `locally_hosted_kg` folder (on Windows, `%LOCALAPPDATA%\repo_graphs\repo` if installed via `bootstrap.ps1`, or your git clone):

**PowerShell (5.1 & 7+ CSPRNG):**
```powershell
Copy-Item .env.example .env
# Generate a cryptographically random 256-bit hex token:
$b = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
($b | ForEach-Object { "{0:x2}" -f $_ }) -join ""
```

**Bash / macOS / WSL:**
```bash
cp .env.example .env
openssl rand -hex 32
```

Paste the generated token into `.env` as `KG_API_TOKEN=<your-token>` (keep `.env` private; it is git-ignored).

---

## Step 2 — Create a Free Cloudflare Tunnel

1. Open [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Networks** → **Tunnels** → **Create a tunnel** → **Cloudflared**.
2. Name it (e.g. `local-kg`) and copy the **Tunnel Token** (the long token after `--token` in the install snippet).
3. Paste it into `.env` as `CLOUDFLARE_TUNNEL_TOKEN=<your-tunnel-token>`.
4. In the tunnel's **Public Hostname** tab, add a route:
   - **Subdomain / Domain:** e.g. `kg.yourdomain.com`
   - **Service Type:** `HTTP` — **must be `HTTP`, NOT `HTTPS`!** Cloudflare terminates TLS at the edge; `kg-mcp` listens on plain HTTP inside Docker. Selecting `HTTPS` causes `502 Bad Gateway` (`tls: first record does not look like a TLS handshake`).
   - **URL:** `kg-mcp:8787` *(use `127.0.0.1:8787` instead if you run `cloudflared` natively on Windows rather than via Docker Compose)*

---

## Step 3 — (Optional) Add Cloudflare Access Service Token (Edge Auth)

For extra defense-in-depth so internet scanners never even reach your home PC:

1. In Cloudflare Zero Trust → **Access** → **Service Auth** → **Service Tokens** → **Create Service Token** (e.g. `kg-agents`). Save the generated **Client ID** and **Client Secret**.
2. Go to **Access** → **Applications** → **Add an application** → **Self-hosted**:
   - **Domain:** `kg.yourdomain.com`
   - **Policy action:** `Service Auth`
   - **Include rule:** Service Token = `kg-agents`

---

## Step 4 — Start the Stack Locally

Start FalkorDB + `kg-mcp` + `cloudflared` together:

```bash
docker compose -f docker-compose.yml -f docker-compose.cloudflare.yml up -d --build --remove-orphans
```

> **Windows Tray note:** Once `.env` contains both `KG_API_TOKEN` and `CLOUDFLARE_TUNNEL_TOKEN`, [`kg-tray.ps1`](../scripts/windows/kg-tray.ps1) automatically reloads `.env`, switches to `docker-compose.cloudflare.yml`, and authenticates its local health checks and `kg watch` syncs. Click **Start KG** or **Rebuild & Restart KG** after editing `.env` to apply the overlay (it passes `--remove-orphans`, so removing `CLOUDFLARE_TUNNEL_TOKEN` later also tears down `cloudflared`).

Verify locally:
```bash
# Unauthenticated health returns minimal liveness only (when no CF Access gate is active):
curl -s https://kg.yourdomain.com/health
# -> {"status":"ok","auth_required":true}

# Unauthenticated MCP returns 401:
curl -i https://kg.yourdomain.com/mcp

# Authenticated kg CLI check:
export KG_URL=https://kg.yourdomain.com
export KG_TOKEN="<your-KG_API_TOKEN>"
# Optional if you enabled Cloudflare Access in Step 3:
# export KG_CF_ACCESS_CLIENT_ID="<client-id>"
# export KG_CF_ACCESS_CLIENT_SECRET="<client-secret>"
kg health
```

---

## Token Reference (Don't Mix These Up)

This setup uses up to **three** distinct credentials — keep each in its own variable:

| Token / Variable | Where It Goes | Format | Purpose |
|---|---|---|---|
| `KG_API_TOKEN` ↔ `KG_TOKEN` | Server `.env` (`KG_API_TOKEN`) and every local/remote client (`KG_TOKEN`) | 64-char hex (generated in Step 1) | Bearer token verified by `kg-mcp` (`Authorization: Bearer <token>`). |
| `CLOUDFLARE_TUNNEL_TOKEN` | Server `.env` **only** | Long base64 JWT (`eyJ...`) | Authenticates the `cloudflared` container to Cloudflare. Never given to clients. |
| `KG_CF_ACCESS_CLIENT_ID` + `KG_CF_ACCESS_CLIENT_SECRET` | Remote clients **only** (when Step 3 is enabled) | `<hex>.access` + secret | Cloudflare Access edge auth headers (`CF-Access-Client-Id` / `CF-Access-Client-Secret`). **Do not put the `*.access` ID in `KG_TOKEN`.** |

---

## Step 5 — Configure Local & Remote Agents

### Local PC (`kg` CLI)
Set `KG_TOKEN` in your user environment (so local `kg` calls against `http://127.0.0.1:8787` authenticate automatically):

**Windows PowerShell (persisted for your user):**
```powershell
[Environment]::SetEnvironmentVariable("KG_TOKEN", "<your-KG_API_TOKEN>", "User")
```

*(Restart open terminals/IDEs after setting a User env var. Prefer `KG_TOKEN` over `--token` so secrets do not appear in shell history or process lists. Local `127.0.0.1:8787` calls do not need `KG_CF_ACCESS_*` headers.)*

### Remote / Cloud AI Sessions (e.g. Antigravity Remote VMs, Cloud Agents)

To let a cloud session read and write your local KG, give it:

1. **Outbound HTTPS access** to your tunnel hostname (e.g. add `kg.yourdomain.com` to `allowed_hosts` / network allowlist, or use Turbo mode). Your local PC and Docker Desktop must be awake and running.
2. **Environment variables / secrets** in the cloud session:
   ```bash
   export KG_URL=https://kg.yourdomain.com         # no trailing /mcp
   export KG_TOKEN="<your-64-char-KG_API_TOKEN>"   # matches .env KG_API_TOKEN
   export KG_ACTOR=agent:antigravity               # required for writes
   # Only if you enabled Cloudflare Access in Step 3 (both must be set together):
   export KG_CF_ACCESS_CLIENT_ID="<id>.access"
   export KG_CF_ACCESS_CLIENT_SECRET="<client-secret>"
   ```
3. **Bootstrap `kg` inside the cloud VM** (requires Node.js 22+; no git clone needed). Either run `bash scripts/install-kg.sh`, or pull `kg` directly from your tunneled server using `curl --config -` (so tokens stay out of `ps`/process args):
   ```bash
   mkdir -p ~/.local/bin
   {
     printf 'header = "Authorization: Bearer %s"\n' "$KG_TOKEN"
     if [ -n "${KG_CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${KG_CF_ACCESS_CLIENT_SECRET:-}" ]; then
       printf 'header = "CF-Access-Client-Id: %s"\n' "$KG_CF_ACCESS_CLIENT_ID"
       printf 'header = "CF-Access-Client-Secret: %s"\n' "$KG_CF_ACCESS_CLIENT_SECRET"
     fi
   } | curl -fsS --config - "${KG_URL}/cli/kg.mjs" -o ~/.local/bin/kg
   chmod +x ~/.local/bin/kg
   export PATH="$HOME/.local/bin:$PATH"
   kg health
   kg brief --summary
   ```

> **Never commit tokens to `.kg/config.json`:** `.kg/config.json` intentionally stores only non-secret settings (`graph`, `backup_dir`, `auto_backup`, optional `url`). For security, `kg` never sends `KG_TOKEN` / `CF-Access-*` headers or runs auto-update against a URL inherited from `.kg/config.json` — always set `KG_URL` (or pass `--url`) explicitly when connecting to an authenticated remote server.

### HTTP MCP Clients (VS Code / Copilot / opencode)
```json
{
  "servers": {
    "repo-graphs": {
      "type": "http",
      "url": "https://kg.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer ${env:KG_TOKEN}",
        "CF-Access-Client-Id": "${env:KG_CF_ACCESS_CLIENT_ID}",
        "CF-Access-Client-Secret": "${env:KG_CF_ACCESS_CLIENT_SECRET}"
      }
    }
  }
}
```
*(Omit the `CF-Access-*` header lines if you did not enable Cloudflare Access in Step 3.)*

---

## Step 6 — (Optional) Jev Tunnel Traffic Watchdog & Audit Log

`kg-mcp` includes a built-in, opt-in **Jev (TypeSafe AI System One) tunnel watchdog** that monitors both inbound and outbound HTTP/MCP traffic crossing your Cloudflare Tunnel (`cf-connecting-ip`, `cf-ipcountry`, `cf-ray`, path, auth status, MCP tool/actor, request bytes, and outbound response bytes — never logging `Authorization` or `CF-Access-*` secrets).

- **Zero local noise:** By default (`KG_WATCHDOG_TUNNEL_ONLY=true`), local loopback health checks from the Windows tray are ignored and produce **0 Jev calls**.
- **Windowed triage + deterministic fast-path:** Aggregates tunnel requests over `KG_WATCHDOG_INTERVAL_MS` (default `60000` ms) and scores them with Jev (`recon_or_probing`, `data_exfiltration_risk`, `anomalous_mcp_usage`, `severity`, `primary_category`), plus deterministic fast-path rules (`401` bursts, `413` oversized payloads, `404` probing, large outbound responses).
- **Fail-safe alerts:** Sends a color-coded Discord embed when `DISCORD_WEBHOOK_URL` is configured (and logs a structured `[kg-watchdog] ALERT:` line to container logs).

To enable it, add your keys to `.env` and click **Rebuild & Restart KG** (or re-run `docker compose -f docker-compose.yml -f docker-compose.cloudflare.yml up -d --build`):

```dotenv
TYPESAFE_API_KEY=<your-typesafe-api-key>
DISCORD_WEBHOOK_URL=<your-discord-webhook-url>
# Optional overrides:
# JEV_MODEL=jev-latest
# KG_WATCHDOG_INTERVAL_MS=60000
# KG_WATCHDOG_TUNNEL_ONLY=true
# KG_AUDIT_LOG_PATH=/tmp/kg-audit.jsonl
```

---

## Token Rotation (Zero-Downtime Grace Period)

`kg-mcp` supports zero-downtime rotation for both `KG_API_TOKEN` and `KG_ADMIN_TOKEN` via optional previous-token grace variables (`KG_API_TOKEN_PREVIOUS` / `KG_API_TOKEN_PREVIOUS_EXPIRES_AT` and `KG_ADMIN_TOKEN_PREVIOUS` / `KG_ADMIN_TOKEN_PREVIOUS_EXPIRES_AT`). While a grace window is active, both the new and previous tokens are accepted, and authenticated `GET /health` responses include non-secret `auth_rotation` status.

```bash
# Rotate the API token with a 24-hour grace period, update Windows User KG_TOKEN, and restart kg-mcp
npm run rotate-tokens -- --target api --grace-hours 24 --update-user-env --restart

# Rotate both API and admin tokens (or preview with --dry-run)
npm run rotate-tokens -- --target both --grace-hours 24 --restart

# Immediately revoke previous grace-period tokens without rotating the active token
npm run rotate-tokens -- --target both --revoke-previous --restart
```

On Windows, you can also right-click the **repo_graphs KG** tray icon and use **Tokens → Rotate API Token / Rotate Admin Token / Rotate Both Tokens / Revoke Previous Tokens Now**.
---

## Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| `502 Bad Gateway` and `cloudflared` logs `tls: first record does not look like a TLS handshake` | Tunnel Public Hostname Service Type is set to `HTTPS` (`https://kg-mcp:8787`) | Change Service Type in Cloudflare Zero Trust → Tunnels → Public Hostname to **`HTTP`** (`http://kg-mcp:8787`). |
| `401 UNAUTHORIZED` (`Missing or invalid Bearer token`) | `KG_TOKEN` is unset, stale, or set to a Cloudflare Access `*.access` ID instead of `KG_API_TOKEN` | Set `KG_TOKEN` to the exact `KG_API_TOKEN` in `.env`, then restart open terminals/IDEs. |
| `302` redirect to a Cloudflare Access login page | Cloudflare Access is enabled on the hostname, but `KG_CF_ACCESS_CLIENT_ID` / `KG_CF_ACCESS_CLIENT_SECRET` are missing or mismatched | Set **both** `KG_CF_ACCESS_CLIENT_ID` and `KG_CF_ACCESS_CLIENT_SECRET` in the remote session (and verify the Service Auth policy matches the application domain). |
| `repo-graphs-cloudflared` container is not running | Stack was started without `-f docker-compose.cloudflare.yml`, or `.env` was missing `KG_API_TOKEN` / `CLOUDFLARE_TUNNEL_TOKEN` | Ensure both tokens are in `.env`, then run `docker compose -f docker-compose.yml -f docker-compose.cloudflare.yml up -d --remove-orphans` (or click **Start KG** in the Windows tray). |
| `kg` exits with code `3` (`SERVER_UNREACHABLE`) from a cloud VM | Outbound HTTPS to your tunnel domain is blocked, or your local PC / Docker Desktop is offline | Allowlist your tunnel hostname in the cloud session and verify `docker ps` shows `repo-graphs-mcp` (healthy) and `repo-graphs-cloudflared` (running) on your local PC. |
