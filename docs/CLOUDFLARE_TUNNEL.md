# Exposing Your Local KG Safely via Cloudflare Tunnel

Run your Knowledge Graph on your local PC (keeping your local Windows tray, `.kg/` watcher, FalkorDB Browser UI on `127.0.0.1:3000`, and host-only `npm run approve` untouched) while letting **remote/cloud AI sessions** read and write to it over HTTPS.

## Security Model

- **Zero open router ports:** `cloudflared` makes an outbound-only connection to Cloudflare's edge.
- **FalkorDB stays loopback-only:** Only `kg-mcp` (port `8787`) is routed through the tunnel. FalkorDB (`6379`) and its Browser UI (`3000`) remain bound strictly to `127.0.0.1`.
- **Mandatory Bearer auth (`KG_API_TOKEN`):** `docker-compose.cloudflare.yml` refuses to start unless `KG_API_TOKEN` is set in `.env`. All `/mcp`, `/graphs/*`, and `/cli/*` endpoints require `Authorization: Bearer <token>` (compared in constant time via SHA-256 + `crypto.timingSafeEqual`). Unauthenticated `GET /health` returns only minimal liveness (`{"status":"ok","auth_required":true}`) without disclosing graph names or counts.
- **Human-gated guardrails stay enforced:** `ENABLE_MCP_DECISION_APPROVAL` remains `false`, `cypher_read` remains read-only, hard deletes are forbidden, and force-restore/clear remain host-CLI-only.
- **Optional edge defense-in-depth:** Add a Cloudflare Access Service Token policy so unauthenticated requests are rejected at Cloudflare's edge before ever reaching your PC.

---

## Step 1 — Generate an API Token & Create `.env`

In your local `locally_hosted_kg` folder (on Windows, `%LOCALAPPDATA%\repo_graphs\repo` if installed via `bootstrap.ps1`, or your git clone):

**PowerShell:**
```powershell
Copy-Item .env.example .env
# Generate a 256-bit random token:
-join ((1..32) | ForEach-Object { "{0:x2}" -f (Get-Random -Maximum 256) })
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
   - **Service Type:** `HTTP`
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
docker compose -f docker-compose.yml -f docker-compose.cloudflare.yml up -d --build
```

> **Windows Tray note:** Once `.env` contains both `KG_API_TOKEN` and `CLOUDFLARE_TUNNEL_TOKEN`, restarting [`kg-tray.ps1`](../scripts/windows/kg-tray.ps1) automatically picks up `docker-compose.cloudflare.yml` and authenticates its local health checks and `kg watch` syncs.

Verify locally:
```bash
# Unauthenticated health returns minimal liveness only:
curl -s https://kg.yourdomain.com/health
# -> {"status":"ok","auth_required":true}

# Unauthenticated MCP returns 401:
curl -i https://kg.yourdomain.com/mcp

# Authenticated kg CLI check:
export KG_URL=https://kg.yourdomain.com
export KG_TOKEN=<your-KG_API_TOKEN>
# Optional if you enabled Cloudflare Access in Step 3:
# export KG_CF_ACCESS_CLIENT_ID=<client-id>
# export KG_CF_ACCESS_CLIENT_SECRET=<client-secret>
kg health
```

---

## Step 5 — Configure Local & Remote Agents

### Local PC (`kg` CLI)
Set `KG_TOKEN` in your user environment (so local `kg` calls against `http://127.0.0.1:8787` authenticate automatically):

**Windows PowerShell (persisted for your user):**
```powershell
[Environment]::SetEnvironmentVariable("KG_TOKEN", "<your-KG_API_TOKEN>", "User")
```

*(Restart open terminals/IDEs after setting a User env var.)*

### Remote / Cloud AI Sessions (e.g. Antigravity Remote VMs)
1. Allow outbound HTTPS to `kg.yourdomain.com` in your cloud session settings (add `kg.yourdomain.com` to `allowed_hosts`, or use Turbo mode).
2. Set environment variables in the remote session:
   ```bash
   export KG_URL=https://kg.yourdomain.com
   export KG_TOKEN="<your-KG_API_TOKEN>"
   export KG_ACTOR=agent:antigravity
   # If using Cloudflare Access Service Tokens:
   export KG_CF_ACCESS_CLIENT_ID="<client-id>"
   export KG_CF_ACCESS_CLIENT_SECRET="<client-secret>"
   ```
3. Install `kg` directly from your tunneled endpoint (or run `bash scripts/install-kg.sh`):
   ```bash
   mkdir -p ~/.local/bin
   curl -fsSL -H "Authorization: Bearer ${KG_TOKEN}" "${KG_URL}/cli/kg.mjs" -o ~/.local/bin/kg
   chmod +x ~/.local/bin/kg
   kg brief --summary
   ```

> **Never commit tokens to `.kg/config.json`:** `.kg/config.json` intentionally stores only non-secret settings (`graph`, `backup_dir`, `auto_backup`, optional `url`). Always pass `KG_TOKEN` and `KG_CF_ACCESS_*` via environment variables or secret stores.

### HTTP MCP Clients (VS Code / Copilot / opencode)
```json
{
  "servers": {
    "repo-graphs": {
      "type": "http",
      "url": "https://kg.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer ${env:KG_TOKEN}"
      }
    }
  }
}
```
