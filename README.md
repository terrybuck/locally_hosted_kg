# repo_graphs

A standalone, containerized, **deterministic** local Knowledge Graph service built for AI coding agents to read and contribute to project plans, decisions, and remaining actions.

- **Graph engine:** [FalkorDB](https://www.falkordb.com/) (OpenCypher, ~150 MB RAM, built-in Browser UI on `127.0.0.1:3000`).
- **Durability & auditability:** Every mutation is validated, serialized per graph, and appended with `fsync` to `graphs/<project>/events.jsonl` before applying Cypher. FalkorDB can be wiped and rebuilt identically from `events.jsonl` at any time.
- **Interface:** Local Streamable HTTP MCP server (`http://127.0.0.1:8787/mcp`) **plus** a zero-dependency, self-updating, AI-optimized CLI (`kg`) served from the same endpoint (`/cli/kg.mjs`).
- **Human views:** Zero hardcoded dashboard UI to maintain — agents query deterministic JSON via `export_view` / `audit_graph` and render bespoke local `.html` views on demand.

---

## Quick Start

```bash
docker compose up -d --build
# On Linux hosts where `id -u` is not 1000:
# KG_UID=$(id -u) KG_GID=$(id -g) docker compose up -d --build
```

Verify health:
```bash
curl http://127.0.0.1:8787/health
```

FalkorDB Browser UI (raw graph inspection): `http://127.0.0.1:3000` (localhost only).

### Windows 1-Shot Install (System Tray, Auto-Start, `kg` CLI & Global Antigravity Skill)

With **Docker Desktop** and an authenticated **GitHub CLI** (`gh auth login`), install or upgrade the KG taskbar tray app, `kg` CLI, and global Antigravity skill in one PowerShell command without manually cloning the repo:

```powershell
gh api repos/terrybuck/locally_hosted_kg/contents/scripts/windows/bootstrap.ps1 -H "Accept: application/vnd.github.raw" | Out-String | iex
```

This installs (or safely updates) a managed copy in `%LOCALAPPDATA%\repo_graphs\repo`, rebuilds and restarts the KG Docker stack and taskbar tray icon (green/amber/red health status, one-click FalkorDB UI, Start/Restart/Rebuild/Stop, **Sync `.kg/` Backups Now**, live logs, **Start with Windows** toggle, and **Stop KG & Quit**), installs `kg` (`kg.mjs`, `kg.cmd`, and POSIX `kg` shim) into `%LOCALAPPDATA%\repo_graphs\bin` on your User `PATH`, and installs the global Antigravity skill at `%USERPROFILE%\.gemini\antigravity\skills\knowledge-graph-cli\SKILL.md`. Restart any already-open Antigravity or terminal windows afterward so they pick up `kg` on `PATH` and the new skill.

If you already cloned the repo locally, you can also run directly from your clone:

```powershell
# Launch immediately (or double-click scripts\windows\start-kg-tray.cmd)
scripts\windows\start-kg-tray.cmd

# Install Start Menu shortcut + auto-start on Windows login + launch now
powershell -ExecutionPolicy Bypass -File scripts\windows\install-windows-tray.ps1 -Startup -Launch

# Install/reinstall the standalone self-updating `kg` CLI on PATH + global Antigravity skill
# (pass -WaitSeconds 180 while Docker is starting, or -SkipSkill to skip the skill)
powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1

# Remove shortcuts
powershell -ExecutionPolicy Bypass -File scripts\windows\install-windows-tray.ps1 -Uninstall
```

---

## Self-Updating AI CLI (`kg`) — For Antigravity, Copilot & Terminal Agents

Instead of configuring MCP or loading 25+ tool schemas into every prompt, coding agents with shell access (**Antigravity**, **GitHub Copilot CLI / VS Code terminal**, **opencode**, etc.) can invoke `kg` directly from any repo or directory.

### Install `kg` & Global Antigravity Skill

```bash
# Linux / macOS / WSL (installs ~/.local/bin/kg + ~/.gemini/antigravity/skills/knowledge-graph-cli/SKILL.md)
bash scripts/install-kg.sh [--wait 180] [--skip-skill]
# Or install just the CLI directly from a running KG server without cloning:
mkdir -p ~/.local/bin && curl -fsSL http://127.0.0.1:8787/cli/kg.mjs -o ~/.local/bin/kg && chmod +x ~/.local/bin/kg
```

```powershell
# Windows (installs kg.mjs + kg.cmd + POSIX kg into %LOCALAPPDATA%\repo_graphs\bin on User PATH
# plus %USERPROFILE%\.gemini\antigravity\skills\knowledge-graph-cli\SKILL.md)
powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1
```

### AI-Optimized Workflow

```bash
# Set once per session (or pass -a / --actor)
export KG_ACTOR=agent:antigravity   # or agent:copilot

# 1-shot session briefing (health + ready/in-progress frontier + pending ADRs + audit)
kg brief --summary

# Pick work & inspect full context
kg frontier --phase phase:mvp --summary
kg context act:gh-12

# Mutate with flags, inline JSON (--input), or piped stdin (--stdin); preview with --dry-run
kg set-status act:gh-12 in_progress -r "Starting slice"
kg set-status act:gh-12 done -e "PR #42 merged, gates green" -r "Completed slice"
echo '{"id":"act:new","title":"Example","kind":"slice","rationale":"Plan"}' | kg upsert-action --stdin --dry-run

# Discover live tools & exact JSON schemas dynamically from the server
kg tools
kg schema propose-decision

# Batch multiple calls in one shell invocation
kg batch --input '[{"tool":"frontier","args":{"limit":5}},{"tool":"decisions"}]'

# Print ready-to-paste instructions for AGENTS.md / .github/copilot-instructions.md / Antigravity skills
kg prompt
```

**Why `kg` is AI-friendly:**
- **TTY-aware compact output:** Emits single-line compact JSON in non-TTY/agent shells (saving tokens), pretty JSON in interactive terminals, and dense `--summary` / `--fields a,b` projections on demand.
- **Structured errors & deterministic exit codes:** Non-TTY errors emit `{"error","message","hint"}` on `stderr` with exit codes `0` (ok), `1` (guardrail/server error), `2` (usage/validation), `3` (server unreachable).
- **Doubly self-updating:**
  1. **Schema-driven commands:** Fetches live schemas from `/mcp` (`tools/list`), so any new server tool works immediately via `kg <tool>` or `kg call <tool>`.
  2. **Atomic binary self-update:** Checks `GET /cli/version` (cached 60s, <600ms timeout), verifies SHA-256 against `GET /cli/kg.mjs`, atomically swaps itself, and re-execs cleanly. Opt out with `KG_NO_AUTO_UPDATE=1` or `--no-update`, or update manually via `kg update [--check] [--source server|github]` (uses `gh` for private repo releases).
- **Preserves all guardrails:** Talks to the running KG server (`http://127.0.0.1:8787`), preserving per-graph write serialization, `events.jsonl` fsync durability, and human-only Decision approval.

---

## Connecting Local Coding Agents (MCP)

### VS Code / GitHub Copilot (`.vscode/mcp.json`)
```json
{
  "servers": {
    "repo-graphs": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp"
    }
  }
}
```

### Copilot CLI / opencode
Point your HTTP MCP client configuration at:
- **URL:** `http://127.0.0.1:8787/mcp`
- **Transport:** Streamable HTTP (`POST`; raw HTTP callers must include `Accept: application/json, text/event-stream`)

**Key MCP tools exposed:**
- **Read / Projection:** `list_graphs`, `search_nodes`, `get_frontier` (leaf `ready`, `in_progress`, `blocked`, plus separate `containers`), `get_action_context`, `get_plan_tree`, `get_pending_decisions`, `get_subgraph`, `audit_graph`, `export_view` (`mvp_roadmap | critical_path | decisions | tech_debt | history | full`), `get_node_history`, `get_decision_history`, `get_change_log`, `cypher_read`
- **Agent Write:** `upsert_action`, `update_action` (partial metadata patch), `update_action_status`, `link_nodes`, `supersede_action`, `propose_decision`, `propose_decision_supersede`, `record_finding`, `resolve_finding`, `upsert_artifact`, `update_artifact_gate`, `write_snapshot`

---

## Core Ontology & Guardrails

- **6 Node Types:** `Phase`, `Decision`, `Constraint`, `Action`, `Artifact`, `Finding`
- **7 Edge Types:** `PART_OF`, `DEPENDS_ON`, `SUPERSEDES`, `GOVERNED_BY`, `TOUCHES`, `IMPLEMENTS`, `DISCOVERED_IN`
- **Deterministic invariants enforced on every write:**
  1. **No hard deletes** — supersede, obsolete, defer, or resolve only (with mandatory `actor` + `rationale`).
  2. **Cycle rejection** on `DEPENDS_ON` and `PART_OF`.
  3. **Evidence required** to transition an `Action` to `done`.
  4. **Decision approval gate** — coding agents can only create `Decision` nodes as `proposed` (and propose supersessions); promoting to `accepted` requires explicit human approval via CLI (`npm run approve`).
  5. **Computed ready frontier** — `get_frontier` derives ready vs blocked actions directly from `DEPENDS_ON` edges and open blocking `Finding`s.

---

## Admin CLI Commands

```bash
# Build all workspaces
npm run build

# Run unit + live FalkorDB/MCP integration tests
npm test

# Refresh Artifact nodes and .playbook quality gates non-destructively
npm run sync:artifacts -- <graph> --repo /path/to/repo

# Human-gated ADR approval / rejection / deferral
npm run approve -- <graph> dec:example --note "Approved architecture decision"
npm run approve -- <graph> dec:other --reject --note "Deferring out-of-scope proposal"

# Export canonical sorted snapshot.json (git-diff friendly)
npm run snapshot -- <graph>

# Rebuild FalkorDB cleanly from graphs/<graph>/events.jsonl
npm run replay -- <graph>

# Run graph integrity audit, history, or structured JSON export
npm run audit -- <graph>
npm run export -- <graph> --view mvp_roadmap
npm run history -- <graph> <node_id>
npm run decision-history -- <graph>
npm run changelog -- <graph> --scope decisions --exclude-seed
```

---

## Deterministic Quality Gates

Run the full validation pipeline locally (also enforced on every PR in `.github/workflows/gates.yml` with a FalkorDB service container):

```bash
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

---

## Per-Repo & Local Folder Backups (`.kg/`)

Each project repository or local folder can store its own canonical Knowledge Graph backup inside **`.kg/`** (versioned alongside its code and PRs, instead of committing project data into `repo_graphs`):

```bash
# Inside any project repo or local folder (no .git required)
kg init my_project                         # creates .kg/config.json, registers workspace & syncs .kg/
# Or point at a custom local folder / backup location:
kg init my_project --dir /path/to/folder --backup-dir ./custom-kg

# Day-to-day: `kg` auto-detects .kg/config.json (walking up from cwd), selects the graph,
# and automatically updates .kg/events.jsonl + .kg/snapshot.json on every write!
kg set-status act:1 done -e "PR #12 merged" -r "Completed slice"

# Reconcile after `git pull`, branch switch, or fresh clone:
kg sync                                    # auto-backs up if server is ahead; fast-forwards if .kg/ is ahead
kg backup                                  # export server -> local .kg/
kg restore                                 # safe fast-forward replay of local .kg/events.jsonl -> FalkorDB

# Auto-sync MCP writes too (covers direct HTTP MCP clients like VS Code Copilot / opencode):
# - On Windows, the KG system tray automatically mirrors server changes to registered .kg/ folders.
# - On Linux/macOS (or headless hosts), run the lightweight watcher:
kg watch [--once] [--interval 5000]
kg workspaces [--prune]
```

Skip automatic `.kg/` backups on a write with `--no-backup` (or `KG_NO_AUTO_BACKUP=1`, or `"auto_backup": false` in `.kg/config.json`).

**Human-only host admin guardrails (blocked over HTTP/MCP from AI):**
- Force-restoring over diverged/ahead server history or replaying newly introduced `approve_decision` events requires the host admin CLI:
  ```bash
  npm run restore -- <graph> /path/to/.kg/events.jsonl [--force]
  ```
- Empty restores are rejected (`EMPTY_RESTORE_FORBIDDEN`). To intentionally wipe a graph as a human:
  ```bash
  npm run clear -- <graph> --confirm <graph>
  ```

> **Server-side runtime cache:** Docker mounts `${KG_GRAPHS_DIR:-./graphs}` at `/data/graphs` for server-side event logs; canonical project backups live in each project's own `.kg/` directory (`kg init <project>` pulls all server events into `.kg/`). You can also point Docker's runtime cache elsewhere via `KG_GRAPHS_DIR`.
