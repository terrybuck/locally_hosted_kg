---
name: knowledge-graph-cli
description: Use the self-updating `kg` CLI to read, search, audit, bootstrap/ingest, and update the local `locally_hosted_kg` Knowledge Graph (knowledge base of project phases, actions, blockers, architectural decisions/ADRs, constraints, artifacts, and empirical findings). Use whenever the user asks about project plans, roadmap, next tasks, ready frontier, decisions, history, recording completed work/findings, initializing/backing up a workspace knowledge graph, or ingesting a repository/folder into a new KG.
---
# Knowledge Graph CLI (`kg`)

Use the self-updating `kg` CLI (from `terrybuck/locally_hosted_kg`) to inspect, bootstrap, and update the Knowledge Graph over HTTP (`KG_URL`, default `http://127.0.0.1:8787`). It talks to the running `kg-mcp` server, preserves all deterministic guardrails and `events.jsonl` durability, auto-updates itself from `/cli/kg.mjs`, and backs up each project's graph into that repo or local folder's `.kg/` directory.

## 1. Preflight & Setup

Check that `kg` is available and the KG server is reachable:

```bash
# Linux / macOS / WSL / Git Bash
export KG_ACTOR=agent:antigravity
kg health
```

```powershell
# Windows PowerShell
$env:KG_ACTOR = "agent:antigravity"
kg health
```

- **If `kg` is not installed yet:**
  - **Windows (1-shot tray + CLI + global skill — requires Docker Desktop & Node.js 22+):**
    `irm https://raw.githubusercontent.com/terrybuck/locally_hosted_kg/main/scripts/windows/bootstrap.ps1 | iex`
  - **Windows (from local checkout, e.g. `%LOCALAPPDATA%\repo_graphs\repo`):**
    `powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1`
  - **Linux / macOS / WSL (from local `locally_hosted_kg` checkout):**
    `bash scripts/install-kg.sh --wait 180`
  - **Direct from a running local KG server:**
    `mkdir -p ~/.local/bin && curl -fsSL "${KG_URL:-http://127.0.0.1:8787}/cli/kg.mjs" -o ~/.local/bin/kg && chmod +x ~/.local/bin/kg`
- **If authenticating to a remote/tunneled KG server (e.g. Cloudflare Tunnel):**
  - Set `KG_URL` (e.g. `https://kg.yourdomain.com`) and `KG_TOKEN` (Bearer token matching server's `KG_API_TOKEN`), plus optional `KG_CF_ACCESS_CLIENT_ID` and `KG_CF_ACCESS_CLIENT_SECRET` if Cloudflare Access Service Tokens are enabled.
  - Never store `KG_TOKEN` or Cloudflare Access secrets inside `.kg/config.json`.
- **If `kg health` exits with code `3` (`SERVER_UNREACHABLE`):**
  - The local KG service (`http://127.0.0.1:8787`) is not running or reachable from this environment (e.g., Docker/Windows KG tray is stopped, or you are inside a cloud VM without network access to the user's localhost).
  - Check whether `KG_URL` / `KG_TOKEN` should be set, or start the Windows KG tray / `docker compose up -d` if Docker is available locally.
  - For read-only offline context, inspect `.kg/snapshot.json` / `.kg/events.jsonl` in the project folder, and let the user know writes require the live KG service.

## 2. Per-Repo & Local Folder `.kg/` Backups

Each project repository or local non-git folder owns its own `.kg/` directory (`config.json`, `events.jsonl`, `snapshot.json` — no `.git` required; custom locations supported via `--dir <path>` / `KG_DIR` or `"backup_dir"` in `.kg/config.json`):

```bash
kg init [graph_name] [--dir P] [--backup-dir D]  # create .kg/config.json, register & sync initial backup
kg sync [--dir P]                                # reconcile local .kg/events.jsonl <-> KG server (run after git pull/checkout)
kg backup [--dir P]                              # export server -> local .kg/events.jsonl & snapshot.json
kg restore [--dir P]                             # safe fast-forward replay of local .kg/events.jsonl -> FalkorDB
kg watch [--once] [--interval ms]                # mirror server mutations (MCP + CLI) into registered .kg/ folders
kg workspaces [--prune]                          # list registered local .kg/ workspaces on this host
```

- **Auto-detection:** Walking up from `cwd`, `kg` automatically reads `.kg/config.json` to select the project's graph (and optional `url`).
- **Auto-backup on write:** Every write command automatically updates `<backup_dir>/events.jsonl` and `<backup_dir>/snapshot.json` after the server commits (opt out with `--no-backup` or `KG_NO_AUTO_BACKUP=1`).
- **Commit with code:** In git repos, commit `.kg/events.jsonl` and `.kg/snapshot.json` alongside code changes so the Knowledge Graph stays versioned per branch and PR.

## 3. Output & Token Efficiency

- In non-TTY agent shells, `kg` emits **compact single-line JSON** on `stdout` and structured JSON errors (`{"error","message","hint"}`) on `stderr`.
- Add `--summary` for dense, human/AI-scannable text on `brief`, `frontier`, `graphs`, `search`, `decisions`, and `audit`.
- Add `--fields a,b,c` to project only needed fields from JSON objects/arrays.
- Target a specific project graph with `-g <graph>` or `KG_GRAPH=<graph>` (otherwise uses `.kg/config.json` or the server's default graph).

## 4. Session-Start & Read Workflow

Start any planning or implementation session with:

```bash
kg sync                             # optional if repo has .kg/ after git pull or branch switch
kg brief --summary                  # 1-shot: health + frontier + pending ADRs + audit
```

Core read commands:

| Goal | Command |
|---|---|
| Ready / in-progress / blocked leaf tasks | `kg frontier [--phase phase:mvp] [--kind slice] [--limit N] [--summary]` |
| Full briefing for one Action | `kg context <action_id>` |
| Keyword / label / status search | `kg search [query] [--label Action] [--status open] [--limit N]` |
| Hierarchical Phase -> Workstream -> Action tree | `kg plan [--phase phase:mvp] [--include-done]` |
| Pending ADRs & supersessions | `kg decisions [--summary]` |
| Neighborhood graph traversal (depth 1-4) | `kg subgraph <root_id> [--depth 2] [--edge-types DEPENDS_ON,PART_OF]` |
| Integrity & drift audit | `kg audit [--stale-days 7] [--summary]` |
| Node / Decision / Graph history | `kg history <node_id>`, `kg decision-history`, `kg changelog [--scope decisions\|plan\|implementation\|all] [--exclude-seed]` |
| Structured view export (for HTML views) | `kg export [mvp_roadmap\|critical_path\|decisions\|tech_debt\|history\|full]` |
| Read-only OpenCypher | `kg cypher "MATCH (a:Action {status:'open'}) RETURN a.id, a.title LIMIT 10"` |
| List all graphs | `kg graphs` |

## 5. Write Workflow & Input Modes

Every write mutation requires an actor (`KG_ACTOR` or `-a/--actor`) and an audit rationale (`-r/--rationale`).

- Use **flags** for short mutations, **`--input '{...}'`** for structured objects, or **`--stdin` / `--input -`** for multi-line descriptions and arrays (avoids shell-quoting issues).
- Add **`--dry-run`** on any write command to inspect the exact resolved tool and JSON payload before mutating.
- Use **`kg batch`** to execute multiple calls in one shell invocation:
  `kg batch --input '[{"tool":"frontier","args":{"limit":5}},{"tool":"decisions"}]'`

Core write commands:

```bash
# Start work
kg set-status <action_id> in_progress -r "Starting implementation"

# Complete work (non-empty --evidence is REQUIRED for done)
kg set-status <action_id> done -e "PR #42 merged, gates green" -r "Completed slice"

# Create or update an Action (or pipe JSON via --stdin)
kg upsert-action act:example -t "Title" -k slice --phase-id phase:mvp -r "Plan slice"
echo '{"id":"act:example","title":"Title","kind":"slice","acceptance_criteria":["Tests pass"],"rationale":"Plan"}' | kg upsert-action --stdin

# Partial metadata edit / edges / supersession
kg update-action <id> -p p1 -r "Raise priority"
kg link <src> <PART_OF|DEPENDS_ON|GOVERNED_BY|TOUCHES|IMPLEMENTS|DISCOVERED_IN> <dst> -r "Link dependency"
kg supersede-action --new-action-id <new_id> --old-action-id <old_id> -r "Replaced scope"

# Architectural Decisions (created as status='proposed' for human approval)
kg propose-decision dec:example -t "Decision title" --why "Detailed rationale" -r "Propose ADR"
kg propose-supersede --new-decision-id <new_dec_id> --old-decision-id <old_dec_id> -r "Propose replacement ADR"

# Findings, Artifacts, Gates, and Snapshots (use --summary="..." with `=` to avoid colliding with the global --summary output flag)
kg finding fnd:example <target_id> -k risk -t "Finding title" --summary="Details" --blocking -r "Recorded finding"
kg resolve-finding <finding_id> --resolution "How it was resolved" -r "Verified fix"
kg upsert-artifact art:example --path path/to/file -k file -r "Track artifact"
kg set-gate <artifact_id> <pass|fail|unknown> --summary="Gate output" -r "Updated gate"
kg snapshot
```

## 6. Dynamic Discovery & Self-Updating

`kg` discovers tools dynamically from the KG server's `/mcp` (`tools/list`) endpoint:

- `kg tools` — list every tool currently exposed by the server.
- `kg schema <command-or-tool>` (or `kg <command> --help`) — inspect exact JSON Schema parameters, required flags, and examples.
- `kg call <tool_name> [flags | --input '{...}']` (or `kg <tool_name>`) — invoke any server tool directly, including newly added server tools.
- `kg update [--check] [--source auto|server|github]` — manually check or update `kg` (auto-update runs automatically every 60s against `/cli/version`; disable with `--no-update` or `KG_NO_AUTO_UPDATE=1`).

## 7. Ontology, Guardrails & Exit Codes

- **6 Node Types:** `Phase`, `Decision`, `Constraint`, `Action`, `Artifact`, `Finding`
- **7 Edge Types:** `PART_OF`, `DEPENDS_ON`, `SUPERSEDES`, `GOVERNED_BY`, `TOUCHES`, `IMPLEMENTS`, `DISCOVERED_IN`
- **Hard guardrails enforced by the server:**
  1. **No hard deletes** — only `supersede-action`, `set-status ... obsolete|deferred`, or `resolve-finding`.
  2. **No cycles** on `DEPENDS_ON` or `PART_OF`, and no multi-phase assignment.
  3. **Evidence required** to transition an `Action` to `done`.
  4. **Human-gated ADRs** — agents can only propose decisions/supersessions; never attempt to self-approve them.
- **Exit codes:** `0` = success, `1` = guardrail / server / sync conflict error, `2` = CLI usage/validation error, `3` = server unreachable.

## 8. Bootstrapping & Ingesting a New Project

When asked to ingest an existing repository or local folder into a new Knowledge Graph:

1. **Preflight & initialize:** Run `kg health` and `kg init <graph_name>` inside the target project folder (check `kg graphs` first so you don't collide with an existing graph).
2. **Survey actual sources first:** Read the repo's `README`, roadmap/planning docs, ADRs, issue exports, CI/build config, and top-level packages/directories. Cite real paths, issues, and PRs—never invent completed work or evidence.
3. **Follow clean ID conventions:**
   - `phase:<slug>` (`order: 0, 1, 2...`, status `completed | active | planned`)
   - `con:<slug>` (hard/soft engineering or product constraints)
   - `dec:<slug>` (ADRs—created as `proposed` for human review)
   - `act:ws-<slug>` (`kind: "workstream"` containers) and `act:<slug>` (`slice | spike | bug | tech_debt | gate_fix | docs` leaf tasks)
   - `art:<path-or-slug>` (key packages, docs, configs, quality gates)
   - `fnd:<slug>` (empirical benchmarks, risks, open questions, root causes)
4. **Seed `Phase` and `Constraint` nodes (optional, for structured roadmaps):** `upsert_phase` and `upsert_constraint` are event-log ops validated by `GraphEventSchema`. On a brand-new empty graph (`seq: 0`), write gap-free `seq: 1..K` JSONL lines into `.kg/events.jsonl` (using actor `cli:seed-<graph>`, **never** including `approve_decision` events) and run `kg restore && kg backup`:
   ```jsonl
   {"seq":1,"ts":"2026-01-01T00:00:01.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_phase","rationale":"Seed Phase 1","payload":{"id":"phase:mvp","name":"Phase 1 — MVP","order":1,"status":"active","exit_criteria":["Core user flow shipped"]}}
   {"seq":2,"ts":"2026-01-01T00:00:02.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_constraint","rationale":"Seed constraint","payload":{"id":"con:local-only","title":"Localhost only","rule":"Bind all services strictly to 127.0.0.1.","severity":"hard","status":"active"}}
   ```
5. **Populate nodes & edges in batches:** Use `kg batch --stdin` (or `kg upsert-action --stdin`, `kg upsert-artifact`, `kg propose-decision`, `kg finding`, `kg link`) to create workstreams, leaf actions (with `phase_id`, `parent_id`, `priority`, `acceptance_criteria`, and `evidence` for already-`done` items), key artifacts, proposed ADRs, findings, and typed edges (`DEPENDS_ON`, `TOUCHES`, `GOVERNED_BY`, `IMPLEMENTS`). Use `--dry-run` first if unsure of payload shape.
6. **Audit & hand off to the human:** Run `kg audit --summary` and `kg brief --summary`, fix any orphan actions or missing links, confirm `.kg/events.jsonl` and `.kg/snapshot.json` are updated, and present any proposed `Decision` IDs so the human can approve them via `npm run approve -- <graph> <dec:id> --note "..."`.
