# locally_hosted_kg

A standalone, containerized, **deterministic** local Knowledge Graph service built for humans and AI coding agents to track project phases, roadmap actions, blockers, architectural decisions (ADRs), constraints, artifacts, and empirical findings—entirely on `127.0.0.1` with zero cloud lock-in.

- **Graph engine:** [FalkorDB](https://www.falkordb.com/) (OpenCypher, ~150 MB RAM, built-in Browser UI on `http://127.0.0.1:3000`).
- **Durability & per-project backups:** Every write is schema-validated, serialized per graph, and appended with `fsync` to `events.jsonl` before applying Cypher. Each project repo (or plain local folder) keeps its own `.kg/` directory (`config.json`, `events.jsonl`, `snapshot.json`) versioned alongside its code.
- **Agent interface:** Local Streamable HTTP MCP server (`http://127.0.0.1:8787/mcp`) **plus** a zero-dependency, self-updating, AI-optimized CLI (`kg`) served from `/cli/kg.mjs`.
- **Human-gated governance:** Coding agents can propose ADRs and update tasks, but cannot hard-delete history, bypass cycles, close tasks without evidence, or self-approve architectural decisions.

---

## Prerequisites

Install these before starting:

| Prerequisite | Required For | Notes |
|---|---|---|
| **Docker** (Docker Desktop on Windows/macOS, or Docker Engine + `docker compose` plugin on Linux) | Running FalkorDB + KG MCP server | Must be running before starting the service. |
| **Node.js 22+** (`node` & `npm`) | Running the `kg` CLI and host admin commands (`npm run approve`, `npm run restore`, etc.) | `kg` is a zero-dependency single-file ESM bundle—no `npm install` needed to use `kg`. |
| **Git** | Cloning the repo and versioning `.kg/` alongside project code | Optional on Windows 1-shot install (falls back to zipball). |
| **GitHub CLI (`gh`)** *(optional)* | Private forks or `kg update --source github` fallback | Not required for installing or using the public `locally_hosted_kg` repo. |

**Localhost ports used (strictly bound to `127.0.0.1` — never exposed to your LAN):**
- `127.0.0.1:8787` — KG Streamable HTTP MCP server + `kg` CLI bundle & sync endpoints
- `127.0.0.1:6379` — FalkorDB (Redis protocol)
- `127.0.0.1:3000` — FalkorDB Browser UI (optional visual graph explorer)

---

## Step-by-Step Setup Guide

### Step 1: Start the KG Service & Install `kg` + Agent Skills

Choose your OS below.

#### Option A — Windows 1-Shot Install (Recommended on Windows)

With **Docker Desktop** running and **Node.js 22+**, run this single PowerShell command (no manual clone or `gh` CLI required):

```powershell
irm https://raw.githubusercontent.com/terrybuck/locally_hosted_kg/main/scripts/windows/bootstrap.ps1 | iex
```

*(On stock Windows PowerShell 5.1 if you see an SSL/TLS error before the script starts, prefix with `[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12;`.)*

What this automatically does:
1. Installs (or safely updates) a managed copy in `%LOCALAPPDATA%\repo_graphs\repo`.
2. Builds and starts the Docker stack (`falkordb` + `kg-mcp`).
3. Launches the lightweight Windows taskbar tray app (green/amber/red health status, one-click FalkorDB Browser, Start/Restart/Rebuild/Stop, **Sync `.kg/` Backups Now**, live logs, **Start with Windows** toggle) and creates Start Menu + Startup shortcuts.
4. Installs `kg` (`kg.mjs`, `kg.cmd`, and POSIX `kg` shim for Git Bash) into `%LOCALAPPDATA%\repo_graphs\bin` and adds it to your User `PATH`.
5. Installs the global Antigravity skill at `%USERPROFILE%\.gemini\antigravity\skills\knowledge-graph-cli\SKILL.md`.

> **Restart any already-open terminals or Antigravity windows** afterward so they pick up `kg` on `PATH` and the newly installed skill.

*(Already cloned the repo on Windows? You can run `scripts\windows\start-kg-tray.cmd`, `powershell -ExecutionPolicy Bypass -File scripts\windows\install-windows-tray.ps1 -Startup -Launch`, and `powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1 -WaitSeconds 180` directly from your clone.)*

#### Option B — Linux, macOS, or WSL (Manual Clone)

```bash
# 1. Clone the repository
git clone https://github.com/terrybuck/locally_hosted_kg.git
cd locally_hosted_kg

# 2. Build and start FalkorDB + KG MCP server in the background
docker compose up -d --build
# Note (Linux only): if `id -u` is not 1000, run:
# KG_UID=$(id -u) KG_GID=$(id -g) docker compose up -d --build

# 3. Install `kg` into ~/.local/bin/kg + global Antigravity skill (waits up to 180s for Docker build)
bash scripts/install-kg.sh --wait 180
```

Make sure `~/.local/bin` is on your `PATH` (e.g., `export PATH="$HOME/.local/bin:$PATH"` in `~/.bashrc` or `~/.zshrc`).

#### Verify Your Installation

```bash
kg health
```

You should see `"status":"ok"` (and you can optionally open FalkorDB Browser at `http://127.0.0.1:3000`).

---

### Step 2: Initialize a Knowledge Graph for Your Project

You can attach a Knowledge Graph to **any git repository or plain local folder** (no `.git` required):

```bash
cd /path/to/your-project
kg init my_project
```

This creates a `.kg/` folder inside your project:
- `.kg/config.json` — tells `kg` which graph belongs to this folder (auto-detected from any subdirectory) and enables auto-backup.
- `.kg/events.jsonl` — append-only, deterministic event log (source of truth).
- `.kg/snapshot.json` — canonically sorted, git-diff-friendly snapshot of all nodes and edges.

Every time you or an AI agent mutates the graph via `kg`, `.kg/events.jsonl` and `.kg/snapshot.json` update automatically. Commit `.kg/` with your code and PRs so your Knowledge Graph stays versioned per branch.

---

### Step 3: Ingest / Populate Your Project's Knowledge Graph

Once `.kg/` is initialized, populate it with your project's phases, architectural decisions, constraints, roadmap actions, key files/artifacts, and open risks.

#### Fastest Way — AI-Guided Ingestion (Recommended)

Open your project in **Antigravity**, **GitHub Copilot**, **Claude Code**, **Codex**, or any terminal coding agent (with the `knowledge-graph-cli` or `kg-ingest` skill available) and paste this prompt:

```text
Initialize and ingest this repository into our local Knowledge Graph using the `kg` CLI
(following your installed `knowledge-graph-cli` / `kg-ingest` skill, or `docs/INGESTION.md` in `locally_hosted_kg`).

1. Run `kg health` and `kg init <project_name>` if `.kg/config.json` does not exist yet.
2. Read the repo's README, roadmap/planning docs, ADRs, configs, and directory structure.
3. Propose a clean initial graph structure to me (Phases, Constraints, Decisions, Workstreams,
   leaf Actions with acceptance criteria & DEPENDS_ON links, key Artifacts, and open Findings).
4. Once I confirm, seed Phases/Constraints (via `.kg/events.jsonl` + `kg restore`) and populate
   Actions, Artifacts, proposed Decisions, Findings, and edges using `kg batch` / `kg` CLI.
5. Run `kg audit --summary` and `kg brief --summary`, fix any orphans or missing links, and list
   any proposed ADRs that need my `npm run approve` sign-off.
```

See **[`docs/INGESTION.md`](docs/INGESTION.md)** for the full step-by-step ingestion playbook, JSONL seed templates, ID conventions, `kg batch` examples, and troubleshooting.

#### Optional: Auto-Scan Repo Files & Quality Gates

From your `locally_hosted_kg` checkout (after `npm ci && npm run build`), you can also non-destructively scan a repository's key files and `.playbook/` gate status into `Artifact` nodes, then pull the new events into your project's `.kg/`:

```bash
npm run sync:artifacts -- my_project --repo /path/to/your-project
cd /path/to/your-project && kg backup
```

---

### Step 4: Connect Any IDE or AI Coding Harness

Because `locally_hosted_kg` exposes both a **zero-dependency shell CLI (`kg`)** and a **standard Streamable HTTP MCP server (`http://127.0.0.1:8787/mcp`)**, it works with virtually any local IDE or agent harness.

#### Harness Compatibility Matrix

| IDE / Agent Harness | Recommended Integration | Actor (`KG_ACTOR`) | Skill / Rules Location |
|---|---|---|---|
| **Antigravity** | `kg` CLI + auto-installed global skill | `agent:antigravity` | `~/.gemini/antigravity/skills/knowledge-graph-cli/SKILL.md` (default) |
| **Claude Code** | `kg` CLI + skill/rules (or HTTP MCP: `claude mcp add --transport http locally-hosted-kg http://127.0.0.1:8787/mcp`) | `agent:claude` | `~/.claude/skills/knowledge-graph-cli/SKILL.md` or `CLAUDE.md` |
| **OpenAI Codex CLI** | `kg` CLI + skill/rules | `agent:codex` | `~/.codex/skills/knowledge-graph-cli/SKILL.md` or `AGENTS.md` |
| **VS Code / GitHub Copilot & Copilot CLI** | `kg` CLI + `.github/copilot-instructions.md` and/or `.vscode/mcp.json` | `agent:copilot` | `.github/copilot-instructions.md` (run `kg prompt`) |
| **Cursor / Windsurf** | `kg` CLI + rules file and/or HTTP MCP URL in MCP settings | `agent:cursor` / `agent:windsurf` | `.cursor/rules/kg.mdc` or `.windsurfrules` (run `kg prompt`) |
| **Cline / Roo Code / opencode / Aider / Goose** | `kg` CLI via shell tool and/or HTTP MCP (`http://127.0.0.1:8787/mcp`) | `agent:<name>` | Project `AGENTS.md` / `.agents/skills/` (run `kg prompt`) |

#### Overriding Install Locations for Different Harnesses

By default, the installers place `skills/knowledge-graph-cli/SKILL.md` into Antigravity's global skills directory (`~/.gemini/antigravity/skills/knowledge-graph-cli`). Override or skip this for any other harness:

```bash
# Linux / macOS / WSL — install skill into Claude Code, Codex, or a repo-local .agents/skills/ folder
KG_SKILL_DIR="$HOME/.claude/skills/knowledge-graph-cli" bash scripts/install-kg.sh --wait 180
KG_SKILL_DIR="$HOME/.codex/skills/knowledge-graph-cli"  bash scripts/install-kg.sh --wait 180
KG_SKILL_DIR="/path/to/repo/.agents/skills/knowledge-graph-cli" bash scripts/install-kg.sh

# Or install only the `kg` CLI binary and skip installing any skill
bash scripts/install-kg.sh --skip-skill

# Optional: also copy the dedicated ingestion skill into your harness's skills directory
mkdir -p "$HOME/.claude/skills/kg-ingest"
cp skills/kg-ingest/SKILL.md "$HOME/.claude/skills/kg-ingest/SKILL.md"
```

```powershell
# Windows — redirect the skill install during 1-shot bootstrap (e.g., for Claude Code or Codex)
$env:KG_SKILL_DIR = "$env:USERPROFILE\.claude\skills\knowledge-graph-cli"
irm https://raw.githubusercontent.com/terrybuck/locally_hosted_kg/main/scripts/windows/bootstrap.ps1 | iex

# Or from a local checkout with explicit flags (-SkillDir or -SkipSkill)
powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1 -SkillDir "$env:USERPROFILE\.codex\skills\knowledge-graph-cli"
powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1 -SkipSkill

# Optional: copy the standalone ingestion skill
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\antigravity\skills\kg-ingest" | Out-Null
Copy-Item skills\kg-ingest\SKILL.md "$env:USERPROFILE\.gemini\antigravity\skills\kg-ingest\SKILL.md"
```

Generate ready-to-paste Markdown rules for any harness (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursor/rules/`; swap `KG_ACTOR=agent:<harness>` as needed):

```bash
kg prompt
```

#### Runtime Overrides (Environment Variables & CLI Flags)

| Override | Env Var | CLI Flag | Purpose |
|---|---|---|---|
| **Agent identity** | `KG_ACTOR` | `-a, --actor` | Identifies who wrote each event (e.g., `agent:claude`, `agent:codex`, `agent:copilot`, `human:alex`). Required on writes. |
| **Server URL** | `KG_URL` | `-u, --url` | Defaults to `http://127.0.0.1:8787` (or `"url"` in `.kg/config.json`). Useful in WSL2 (non-mirrored networking) or custom ports. |
| **Target graph** | `KG_GRAPH` | `-g, --graph` | Overrides `.kg/config.json` and the server's `DEFAULT_GRAPH` (`repo_graphs`). |
| **Workspace dir** | `KG_DIR` | `--dir` | Target a specific project directory or `.kg/` folder outside `cwd`. |
| **Skip auto-backup** | `KG_NO_AUTO_BACKUP=1` | `--no-backup` | Skip automatic `.kg/events.jsonl` + `snapshot.json` backup after writes (or set `"auto_backup": false` in `.kg/config.json`). |
| **Skip auto-update** | `KG_NO_AUTO_UPDATE=1` | `--no-update` | Disable the 60s CLI self-update check against `/cli/version`. |
| **Docker cache / default graph** | `KG_GRAPHS_DIR`, `GRAPHS_DIR`, `DEFAULT_GRAPH` | *(compose / host CLI env)* | Point Docker's `/data/graphs` bind mount outside the repo (`KG_GRAPHS_DIR`); set `GRAPHS_DIR` to the same path when running host `npm run` admin commands. |
| **Scheduled snapshot cron** | `KG_BACKUP_CRON`, `TZ` | *(compose / server env)* | 5-field cron schedule for in-place `graphs/<graph>/snapshot.json` backups (default `"0 2 * * *"` = daily 2:00 AM; set `KG_BACKUP_CRON=off` to disable). Retains full append-only `events.jsonl` history with no pruning; status is reported under `backup_schedule` in `/health`. |
| **GitHub PR backup sidecar** | `KG_BACKUP_GITHUB_TOKEN`, `KG_BACKUP_REPOS`, `KG_BACKUP_BRANCH_PREFIX`, `KG_BACKUP_RUN_ON_START` | *(compose overlay)* | Optional `docker-compose.backup.yml` sidecar (auto-enabled by the Windows tray when configured in `.env`). Runs on `KG_BACKUP_CRON` and opens or updates a `kg-backup/<graph>` PR on each mapped `graph=owner/repo[:kg_path]` whenever the local KG is ahead of remote. |

#### Direct MCP Clients (VS Code / GitHub Copilot / Cursor / Claude Code / opencode)

If a client connects via Streamable HTTP MCP instead of the `kg` CLI, point it at `http://127.0.0.1:8787/mcp`:

**VS Code / GitHub Copilot (`.vscode/mcp.json`):**
```json
{
  "servers": {
    "locally-hosted-kg": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

- **URL:** `http://127.0.0.1:8787/mcp` (or `https://kg.yourdomain.com/mcp` with `Authorization: Bearer <KG_TOKEN>` when tunneled)
- **Transport:** Streamable HTTP (`POST`; raw HTTP callers must include `Accept: application/json, text/event-stream`)

#### Remote / Cloud Session Access (Cloudflare Tunnel + Bearer Auth)

To keep the KG running on your local PC while letting remote/cloud AI sessions read and write to it over HTTPS (without opening any home router ports):
1. Set `KG_API_TOKEN` and `CLOUDFLARE_TUNNEL_TOKEN` in `.env` (see [`.env.example`](.env.example)).
2. Start with the Cloudflare Tunnel overlay:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.cloudflare.yml up -d --build
   ```
3. Point remote/local `kg` sessions at your tunnel with `KG_URL=https://kg.yourdomain.com` and `KG_TOKEN=<token>` (plus optional `KG_CF_ACCESS_CLIENT_ID` / `KG_CF_ACCESS_CLIENT_SECRET` if using Cloudflare Access Service Tokens).

See [`docs/CLOUDFLARE_TUNNEL.md`](docs/CLOUDFLARE_TUNNEL.md) for the complete setup guide.

#### Caveats When Using Different Harnesses

1. **Localhost-only by design (`127.0.0.1:8787`):** Works for any local IDE/CLI on your machine (and WSL2 with mirrored networking; on WSL2 without `networkingMode=mirrored`, point `KG_URL` at your Windows host IP or run Docker inside WSL). **Cloud/remote sandboxes** without access to your machine's `127.0.0.1` can connect over HTTPS using the optional [Cloudflare Tunnel + Bearer Auth setup](docs/CLOUDFLARE_TUNNEL.md), or read your committed `.kg/snapshot.json` and `.kg/events.jsonl` offline (unconfigured remote VMs exit with code `3`, `SERVER_UNREACHABLE`).
2. **MCP-only clients do not auto-backup `.kg/`:** Every write through `kg` CLI automatically updates `.kg/events.jsonl` and `.kg/snapshot.json`. If a harness writes exclusively through direct HTTP MCP, keep the **Windows KG tray** running (auto-mirrors registered `.kg/` workspaces) or run **`kg watch`** in the background on Linux/macOS.
3. **Shell-quoting differences (PowerShell vs. Bash) & `--summary="..."`:** Some harnesses execute commands through PowerShell on Windows and Bash on Linux/macOS. For multi-line descriptions, arrays, or batch calls, prefer piping JSON via **`--stdin`** (or `--input -`) instead of complex nested quotes. When passing a tool's `summary` field on the command line (`kg finding`, `kg set-gate`, `kg upsert-artifact`), always use `--summary="..."` (with `=`) so it does not collide with the global `--summary` output-format flag.
4. **Restart open IDEs & terminals after installing:** Already-open terminals and IDE agent sessions cache `PATH` and skill directories; restart them after running `bootstrap.ps1`, `install-kg-cli.ps1`, or `install-kg.sh`.
5. **Human-gated operations apply across every harness:** Regardless of whether you use Antigravity, Claude Code, Codex, Copilot, or raw MCP, promoting `Decision` nodes (`npm run approve -- <graph> <id> --note "..."`), forcing diverged restores (`npm run restore -- <graph> <events.jsonl> --force`), and wiping graphs (`npm run clear -- <graph> --confirm <graph>`) are intentionally restricted to the host CLI.
6. **Non-TTY output behavior:** `kg` automatically switches to single-line compact JSON and JSON `stderr` errors when `stdout` is not a TTY (which covers almost all AI harnesses); pass `--summary` for human/AI-scannable text or `--json` for pretty-printed JSON.

---

### Step 5: Day-to-Day Workflow & Human Approvals

```bash
# Set your actor once per shell session (or pass -a / --actor)
export KG_ACTOR=agent:antigravity   # Windows PowerShell: $env:KG_ACTOR = "agent:antigravity"

# After `git pull` or switching branches: reconcile local .kg/ <-> KG server
kg sync

# One-shot session briefing (health + ready/in-progress frontier + pending ADRs + audit)
kg brief --summary

# Pick the next ready leaf task & read its full context (dependencies, ADRs, constraints, artifacts)
kg frontier --summary
kg context act:example

# Start and complete work (non-empty --evidence is required to mark done)
kg set-status act:example in_progress -r "Starting implementation"
kg set-status act:example done -e "PR #42 merged, tests pass" -r "Completed slice"
```

#### Human-Gated Architectural Decisions (ADRs)
Coding agents can only create `Decision` nodes with `status: "proposed"`. To inspect and approve/reject/defer proposals as a human:

```bash
# View pending proposals from anywhere
kg decisions --summary

# Approve, reject, or defer from your locally_hosted_kg checkout (after `npm ci && npm run build`)
npm run approve -- my_project dec:example --note "Approved architecture decision"
npm run approve -- my_project dec:other --defer --note "Deferring out-of-scope proposal"

# Sync the approved decision back into your project's .kg/ folder
cd /path/to/your-project && kg backup
```

---

## Self-Updating AI CLI (`kg`) Reference

```bash
# Read & query
kg relevant "<query>" [--max-nodes N] [--recent "..."]
kg frontier [--phase phase:mvp] [--kind slice] [--limit N] [--summary]
kg context <action_id>
kg search [query] [--label Action] [--status open] [--limit N]
kg plan [--phase phase:mvp] [--include-done]
kg decisions [--summary]
kg subgraph <root_id> [--depth 2] [--edge-types DEPENDS_ON,PART_OF]
kg audit [--stale-days 7] [--summary]
kg history <node_id>
kg decision-history
kg changelog [--scope decisions|plan|implementation|all] [--exclude-seed]
kg export [mvp_roadmap|critical_path|decisions|tech_debt|history|full]
kg cypher "MATCH (a:Action {status:'open'}) RETURN a.id, a.title LIMIT 10"
kg graphs

# Mutate (set KG_ACTOR or pass -a; supports flags, --input '{...}', or --stdin; preview with --dry-run)
kg upsert-action act:new -t "Title" -k slice --phase-id phase:mvp -r "Plan slice"
echo '{"id":"act:new","title":"Example","kind":"slice","rationale":"Plan"}' | kg upsert-action -a agent:antigravity --stdin --dry-run
kg update-action act:new -p p1 -r "Raise priority"
kg link act:new DEPENDS_ON act:prereq -r "Add dependency"
kg propose-decision dec:id -t "ADR title" --why "Detailed rationale" -r "Propose ADR"
kg finding fnd:id act:new -k risk -t "Risk title" --summary="Details" --blocking -r "Record finding"
kg resolve-finding fnd:id --resolution "Mitigated" -r "Resolved"
kg upsert-artifact art:id --path path/to/file -k file -r "Track artifact"
kg set-gate art:id pass --summary="CI green" -r "Update gate"

# Dynamic schema discovery, batching & self-update
kg tools
kg schema propose-decision
kg batch --input '[{"tool":"frontier","args":{"limit":5}},{"tool":"decisions"}]'
kg update [--check] [--source auto|server|github]
```

> **Note on `--summary="..."`:** Use `=` (e.g. `--summary="CI green"`) when passing a tool's `summary` field so it does not collide with the global `--summary` output-format flag.

**Why `kg` is AI-friendly:**
- **TTY-aware compact output:** Emits single-line compact JSON in non-TTY/agent shells (saving tokens), pretty JSON in interactive terminals, and dense `--summary` / `--fields a,b,c` projections on demand.
- **Structured errors & deterministic exit codes:** Non-TTY errors emit `{"error","message","hint"}` on `stderr` with exit codes `0` (ok), `1` (guardrail/auth/server error), `2` (usage/validation), `3` (server unreachable).
- **Doubly self-updating:** Discovers live schemas from `/mcp` (`tools/list`) and atomically self-updates from `GET /cli/version` + `GET /cli/kg.mjs` (SHA-256 verified, 60s cache; opt out with `--no-update` or `KG_NO_AUTO_UPDATE=1`).

---

## Core Ontology & Guardrails

- **6 Node Types:** `Phase`, `Decision`, `Constraint`, `Action`, `Artifact`, `Finding`
- **7 Edge Types:** `PART_OF`, `DEPENDS_ON`, `SUPERSEDES`, `GOVERNED_BY`, `TOUCHES`, `IMPLEMENTS`, `DISCOVERED_IN`
- **Deterministic invariants enforced on every write:**
  1. **No hard deletes** — supersede, obsolete, defer, or resolve only (with mandatory `actor` + `rationale`).
  2. **Cycle rejection** on `DEPENDS_ON`, `PART_OF`, and `SUPERSEDES`, plus single-phase assignment.
  3. **Evidence required** to transition an `Action` to `done`.
  4. **Decision approval gate** — coding agents can only create `Decision` nodes as `proposed` (and propose supersessions); promoting to `accepted` requires explicit human approval (`npm run approve`).
  5. **Computed ready frontier** — `get_frontier` derives ready vs blocked leaf actions directly from `DEPENDS_ON` edges and open blocking `Finding`s.

**Key MCP tools exposed:**
- **Read / Projection:** `list_graphs`, `search_nodes`, `get_frontier`, `get_action_context`, `get_plan_tree`, `get_pending_decisions`, `get_subgraph`, `audit_graph`, `export_view`, `get_node_history`, `get_decision_history`, `get_change_log`, `cypher_read`
- **Agent Write:** `upsert_action`, `update_action`, `update_action_status`, `link_nodes`, `supersede_action`, `propose_decision`, `propose_decision_supersede`, `record_finding`, `resolve_finding`, `upsert_artifact`, `update_artifact_gate`, `write_snapshot`

---

## Per-Repo & Local Folder Backups (`.kg/`)

```bash
# Inside any project repo or local folder (no .git required)
kg init my_project                         # creates .kg/config.json, registers workspace & syncs .kg/
kg init my_project --dir /path/to/folder --backup-dir ./custom-kg

# Reconcile after `git pull`, branch switch, or fresh clone:
kg sync                                    # backs up if server is ahead; fast-forwards if .kg/ is ahead
kg backup                                  # export server -> local .kg/
kg restore                                 # safe fast-forward replay of local .kg/events.jsonl -> FalkorDB

# Mirror direct MCP writes on Linux/macOS (Windows tray does this automatically):
kg watch [--once] [--interval 5000]
kg workspaces [--prune]
```

Skip automatic `.kg/` backups on a write with `--no-backup` (or `KG_NO_AUTO_BACKUP=1`, or `"auto_backup": false` in `.kg/config.json`).

**Human-only host admin guardrails (blocked over HTTP/MCP from AI):**
- Restoring over diverged/ahead server history (`--force`) or seeding a fresh FalkorDB volume with an `events.jsonl` that contains historical `approve_decision` events requires the host admin CLI:
  ```bash
  npm run restore -- <graph> /path/to/.kg/events.jsonl [--force]
  ```
- Empty restores are rejected (`EMPTY_RESTORE_FORBIDDEN`). To intentionally wipe a graph as a human:
  ```bash
  npm run clear -- <graph> --confirm <graph>
  ```

> **Server-side runtime cache:** Docker mounts `${KG_GRAPHS_DIR:-./graphs}` at `/data/graphs` for server-side event logs; canonical project backups live in each project's own `.kg/` directory. If you point Docker's runtime cache elsewhere via `KG_GRAPHS_DIR`, set `GRAPHS_DIR` to the same path when running host `npm run` admin commands.

---

## Host Admin CLI & Quality Gates (Developing `locally_hosted_kg`)

Run from a local clone after `npm ci && npm run build`:

```bash
# Admin commands
npm run sync:artifacts -- <graph> --repo /path/to/repo
npm run approve -- <graph> <decision-id> [--reject | --defer] --note "Reason"
npm run restore -- <graph> /path/to/.kg/events.jsonl [--force]
npm run clear -- <graph> --confirm <graph>
npm run snapshot -- <graph>
npm run replay -- <graph>
npm run audit -- <graph>
npm run export -- <graph> --view mvp_roadmap
npm run history -- <graph> <node_id>
npm run decision-history -- <graph>
npm run changelog -- <graph> --scope decisions --exclude-seed

# Full deterministic quality gates (also enforced in .github/workflows/gates.yml)
npm run build && npm run gates
```

| Gate | Command | Threshold / Enforcement |
|---|---|---|
| **Lint & Complexity** | `npm run lint` | `eslint . --max-warnings 0`, `eqeqeq`, `no-explicit-any`, cyclomatic complexity `<= 12` |
| **Duplication** | `npm run duplication` | `jscpd packages --threshold 2` |
| **Static & Graph Invariants** | `npm run invariants` | Zero circular ES imports, strict `127.0.0.1:` compose bindings, `cypherRead -> assertReadOnlyCypher -> roQuery`, gap-free Zod-valid `events.jsonl` matching `snapshot.json` |
| **Code Coverage (V8)** | `npm run coverage` | Statements `>= 90%`, Branches `>= 85%`, Functions `>= 90%`, Lines `>= 90%` |
| **CRAP Score** | `npm run crap` | `CRAP(m) = comp^2 * (1 - cov)^3 + comp <= 6` across all functions |
| **Mutation Testing (Stryker)** | `npm run mutation` | Break `< 80%` (high `>= 90%`) via `@stryker-mutator/vitest-runner` |
