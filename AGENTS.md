# AGENTS.md — `repo_graphs` Knowledge Graph Instructions

This repository hosts the standalone, deterministic **Knowledge Graph** service (FalkorDB + Streamable HTTP MCP server + self-updating `kg` CLI) used by AI coding agents to track project phases, actions, blockers, architectural decisions (ADRs), constraints, artifacts, and empirical findings.

---

## Interacting with the Knowledge Graph via `kg` CLI

Prefer the self-updating **`kg`** CLI over raw MCP calls or manual JSON editing. Output is compact single-line JSON in non-TTY agent shells (add `--summary` for dense text or `--fields a,b,c` to trim payload size).

### 1. Setup & Session Start

```bash
export KG_ACTOR=agent:antigravity   # or agent:copilot / agent:<name>
# Optional: export KG_GRAPH=repo_graphs  (defaults to .kg/config.json or the server's default graph)
# Optional: export KG_URL=http://127.0.0.1:8787  (or https://kg.yourdomain.com via Cloudflare Tunnel)
# Optional: export KG_TOKEN=<bearer-token>       (when server sets KG_API_TOKEN; optional CF Access: KG_CF_ACCESS_CLIENT_ID/SECRET)

kg health                           # verify server, graphs, and CLI sync
kg brief --summary                  # 1-shot: health + frontier + pending ADRs + audit
```

If `kg` is not on `PATH` yet:
- **Linux / macOS / WSL:** `bash scripts/install-kg.sh` (installs `~/.local/bin/kg` + global Antigravity skill `~/.gemini/antigravity/skills/knowledge-graph-cli/SKILL.md`; or `curl -fsSL http://127.0.0.1:8787/cli/kg.mjs -o ~/.local/bin/kg && chmod +x ~/.local/bin/kg`)
- **Windows:** `powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1` (installs `kg` on User `PATH` + global Antigravity skill `%USERPROFILE%\.gemini\antigravity\skills\knowledge-graph-cli\SKILL.md`)
- **From this repo directly:** `node packages/kg-cli/dist/kg.mjs <cmd>` (after `npm run build`)

### 2. Core Read Commands

```bash
kg frontier [--phase phase:mvp] [--kind slice] [--limit N] [--summary]
kg context <action_id>
kg search [query] [--label Action] [--status open] [--limit N]
kg plan [--phase phase:mvp] [--include-done]
kg decisions [--summary]
kg subgraph <root_id> [--depth 2] [--edge-types DEPENDS_ON,PART_OF]
kg audit [--stale-days 7] [--summary]
kg history <node_id>
kg decision-history
kg changelog [--scope decisions|plan|implementation|all] [--exclude-seed] [--limit N]
kg export [mvp_roadmap|critical_path|decisions|tech_debt|history|full]
kg cypher "MATCH (a:Action {status:'open'}) RETURN a.id, a.title LIMIT 10"
kg graphs
```

### 3. Core Write Commands

Every write requires `-a/--actor` (or `KG_ACTOR`) and `-r/--rationale`.
Use **flags** for quick updates, **`--input '{...}'`** or **`--stdin` / `--input -`** for multi-line fields/arrays, and **`--dry-run`** to preview resolved payloads safely.

```bash
kg set-status <action_id> in_progress -r "Starting implementation"
kg set-status <action_id> done -e "PR #N merged, gates pass" -r "Completed slice"
kg upsert-action act:id -t "Title" -k slice --phase-id phase:mvp -r "Plan slice"
echo '{"id":"act:id","title":"Title","kind":"slice","acceptance_criteria":["Tests pass"],"rationale":"Plan"}' | kg upsert-action --stdin
kg update-action <id> -p p1 -r "Adjust priority"
kg link <src> <PART_OF|DEPENDS_ON|GOVERNED_BY|TOUCHES|IMPLEMENTS|DISCOVERED_IN> <dst> -r "Link nodes"
kg supersede-action <new_id> <old_id> -r "Replaced scope"
kg propose-decision dec:id -t "ADR title" --why "Decision rationale" -r "Propose ADR"
kg propose-supersede <new_dec_id> <old_dec_id> -r "Propose replacement ADR"
kg finding fnd:id <target_id> -k risk -s high -t "Title" -d "Details" -r "Record finding"
kg resolve-finding <finding_id> --resolution "Fix verified" -r "Resolve finding"
kg upsert-artifact art:id --path path/to/file -k file -r "Track artifact"
kg set-gate <artifact_id> <pass|fail|unknown> --summary "Gate output" -r "Record gate"
kg snapshot
```

### 4. Dynamic Discovery, Batching & Self-Updating

- `kg tools` — live list of every tool exposed by the KG server.
- `kg schema <command-or-tool>` (or `kg <command> --help`) — exact JSON Schema and example invocation.
- `kg call <tool_name> [flags | --input '{...}']` — invoke any server tool dynamically.
- `kg batch --input '[{"tool":"frontier","args":{"limit":5}},{"tool":"decisions"}]'` — run multiple calls in one command (supports `--continue-on-error` and `--dry-run`).
- `kg update [--check] [--source auto|server|github]` — `kg` auto-updates from `/cli/kg.mjs` on the local server (60s TTL cache; opt out with `--no-update` or `KG_NO_AUTO_UPDATE=1`) and falls back to GitHub releases via `gh`.

### 5. Guardrails & Exit Codes

- **Ontology:** Nodes (`Phase`, `Decision`, `Constraint`, `Action`, `Artifact`, `Finding`); Edges (`PART_OF`, `DEPENDS_ON`, `SUPERSEDES`, `GOVERNED_BY`, `TOUCHES`, `IMPLEMENTS`, `DISCOVERED_IN`).
- **No hard deletes:** Supersede, mark `obsolete`/`deferred`, or resolve findings only.
- **Evidence required:** Marking an `Action` as `done` requires non-empty `--evidence`.
- **Human-gated ADRs:** Agents can only create `Decision` nodes as `proposed` (and propose supersessions); promoting to `accepted` is human-only (`npm run approve`).
- **Exit codes:** `0` = ok, `1` = guardrail or server error, `2` = usage/validation error, `3` = server unreachable (fall back to read-only inspection of `.kg/snapshot.json` or `graphs/<project>/snapshot.json` if the service is offline).

---

## Developing in This Repository

- **Build & bundle:** `npm run build` compiles `packages/core`, `packages/mcp-server`, `packages/cli`, and `packages/kg-cli`, and emits the single-file zero-dependency bundle `packages/kg-cli/dist/kg.mjs`.
- **Deterministic quality gates:** Run `npm run build && npm run gates` (or individually: `lint`, `duplication`, `invariants`, `crap`, `mutation`).
  - Keep functions small (cyclomatic complexity `<= 6` for CRAP `<= 6`, ESLint max `12`, zero `any`).
  - Preserve strict `127.0.0.1:` port bindings in `docker-compose.yml` and `cypherRead` read-only invariants.
- **Graph backups:** After recording mutations, run `kg backup` / `kg snapshot` (or `npm run snapshot -- <graph>`) so `.kg/snapshot.json` matches `.kg/events.jsonl` (enforced by `npm run invariants`).
