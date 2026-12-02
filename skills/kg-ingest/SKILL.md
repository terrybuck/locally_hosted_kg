---
name: kg-ingest
description: Bootstrap and ingest an existing repository or local project folder into a local `locally_hosted_kg` Knowledge Graph using the `kg` CLI. Use whenever the user asks to onboard, seed, bootstrap, or ingest a codebase, docs folder, roadmap, or issue list into a Knowledge Graph.
---
# Knowledge Graph Project Ingestion (`kg-ingest`)

Use this workflow to ingest any existing git repository or local folder into a deterministic Knowledge Graph hosted by `locally_hosted_kg` (`http://127.0.0.1:8787`), creating a clean `.kg/` directory (`config.json`, `events.jsonl`, `snapshot.json`) with zero orphans and full auditability.

## 1. Preflight

1. Set your actor and verify the local KG server is up:
   ```bash
   export KG_ACTOR=agent:antigravity   # Windows PowerShell: $env:KG_ACTOR = "agent:antigravity"
   kg health
   ```
   - If `kg health` exits with code `3` (`SERVER_UNREACHABLE`), stop and ask the user to start Docker / the KG tray app (see `README.md`).
2. Check whether `.kg/config.json` already exists in the project root:
   - **If absent:** Check `kg graphs` to avoid name collisions, then run `kg init <project_name>` (1–64 chars `[a-zA-Z0-9_-]`).
   - **If present:** Run `kg sync` and `kg brief --summary` first so you extend the existing graph non-destructively instead of overwriting or duplicating nodes.

## 2. Survey the Project Before Writing Anything

Read the actual project files—never invent facts, completed work, or evidence:
- Overview & docs: `README.md`, `AGENTS.md`, `CONTEXT.md`, `docs/`, `plan/`, `ADR` folders
- Package/build/CI layout: `package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `docker-compose.yml`, `.github/workflows/`
- Optional issue/PR backlog (if `gh` is available and relevant): open issues and recent merged PRs

Present a brief, scannable ingestion plan to the user (unless they explicitly asked to proceed immediately) listing proposed Phases, Constraints, Decisions, Workstreams, leaf Actions, Artifacts, and open Findings.

## 3. Modeling & ID Conventions

| Node Label | ID Convention | Required / Key Fields |
|---|---|---|
| `Phase` | `phase:<slug>` | `name`, `order` (`0..100`), `status` (`completed \| active \| planned`), `exit_criteria` |
| `Constraint` | `con:<slug>` | `title`, `rule`, `severity` (`hard \| soft`), `status` (`active \| retired`) |
| `Decision` | `dec:<slug>` | `title`, `decision_rationale`, `alternatives`, optional `source_ref` (created `proposed`) |
| `Action` (container) | `act:ws-<slug>` | `title`, `kind: "workstream"`, `priority`, `status`, `phase_id` |
| `Action` (leaf) | `act:<slug>` | `title`, `kind` (`slice \| spike \| bug \| tech_debt \| gate_fix \| docs`), `priority`, `status`, `phase_id`, optional `parent_id`, `acceptance_criteria`, and mandatory `evidence` if `status: "done"` |
| `Artifact` | `art:<path-or-slug>` | `path`, `kind` (`file \| package \| sidecar \| doc \| spike_artifact \| gate`), `gate_status` (`pass \| fail \| unknown`) |
| `Finding` | `fnd:<slug>` | `target_id` (existing `Action` or `Artifact`), `kind` (`benchmark \| risk \| open_question \| bug_root_cause \| spike_result`), `title`, `summary`, optional `blocking` (`true \| false`), optional `source_ref` |

## 4. Seed `Phase` & `Constraint` Nodes (Empty Graph Only)

`upsert_phase` and `upsert_constraint` are event-log operations validated by `GraphEventSchema`. On a fresh graph (`seq: 0`), write gap-free lines (`seq: 1..K`, `graph: "<graph>"`, `actor: "cli:seed-<graph>"`, ISO-8601 `ts`) into `.kg/events.jsonl` and replay via `kg restore`:

```jsonl
{"seq":1,"ts":"2026-01-01T00:00:01.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_phase","rationale":"Seed Phase 0","payload":{"id":"phase:foundation","name":"Phase 0 — Foundation","order":0,"status":"completed","exit_criteria":["Core service and tests working"]}}
{"seq":2,"ts":"2026-01-01T00:00:02.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_phase","rationale":"Seed Phase 1","payload":{"id":"phase:mvp","name":"Phase 1 — MVP","order":1,"status":"active","exit_criteria":["MVP user workflow shipped"]}}
{"seq":3,"ts":"2026-01-01T00:00:03.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_constraint","rationale":"Seed constraint","payload":{"id":"con:no-secrets","title":"No secrets in git","rule":"Never commit tokens or credentials.","severity":"hard","status":"active"}}
```

Then replay into FalkorDB and refresh `.kg/snapshot.json`:
```bash
kg restore
kg backup
```
- Never include `approve_decision` events in `.kg/events.jsonl` during HTTP restore (`APPROVAL_RESTORE_FORBIDDEN` is enforced by design).

## 5. Populate Nodes & Edges with `kg batch`

Write nodes in dependency order (containers -> leaf actions -> artifacts -> proposed decisions -> findings -> edges) using `kg batch --stdin` (preview first with `--dry-run` if desired). Every write automatically backs up `.kg/events.jsonl` and `.kg/snapshot.json`:

1. **Workstreams (`upsert_action`, `kind: "workstream"`):** link to `phase_id`.
2. **Leaf actions (`upsert_action`):** link to `phase_id` and `parent_id` (workstream); include concrete `acceptance_criteria`; include non-empty `evidence` for any action ingested as `status: "done"`.
3. **Key artifacts (`upsert_artifact`):** major packages, entrypoints, configs, docs, CI gates.
4. **Architectural decisions (`propose_decision`):** all existing/proposed ADRs (always created as `status: "proposed"` for human sign-off).
5. **Findings (`record_finding`):** open risks, known bugs, tech debt root causes, or empirical benchmarks.
6. **Edges (`link_nodes`):**
   - `act:B DEPENDS_ON act:A` (B cannot start until A is done — check for cycles!)
   - `act:X TOUCHES art:Y` (`intent: create | modify | test | fix_gate`)
   - `act:X GOVERNED_BY con:C` or `dec:D`
   - `act:X IMPLEMENTS dec:D`

## 6. Verify, Audit & Hand Off

1. Run integrity checks:
   ```bash
   kg audit --summary
   kg brief --summary
   ```
2. Fix any issues surfaced by `kg audit` (orphan actions lacking a `Phase` or parent, missing links, etc.).
3. Report back to the user:
   - Node & edge counts from `.kg/snapshot.json`
   - Ready frontier (`kg frontier --summary`)
   - Exact `npm run approve -- <graph> <dec:id> --note "..."` commands for any proposed `Decision` nodes awaiting human approval
   - Reminder to commit `.kg/config.json`, `.kg/events.jsonl`, and `.kg/snapshot.json` into git (and run `kg backup` after human ADR approvals).
