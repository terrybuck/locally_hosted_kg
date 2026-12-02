# Project Ingestion & Bootstrapping Playbook

This guide explains how to ingest an existing repository (or plain local project folder) into a fresh **Knowledge Graph** using `kg`—either with an AI coding agent or manually.

---

## 1. Quick Start: Copy-Paste Prompt for an AI Agent

Make sure the KG service is running (`kg health` returns `"status":"ok"`), then open your project in **Antigravity**, **GitHub Copilot**, **Claude Code**, **Codex**, or another coding agent and paste:

```text
Ingest this project into our local Knowledge Graph (`locally_hosted_kg`) following your
installed `kg-ingest` / `knowledge-graph-cli` skill (or `docs/INGESTION.md` in `locally_hosted_kg`):

1. Verify `kg health` and run `kg init <project_name>` if `.kg/config.json` does not exist yet.
2. Survey the project's README, roadmap/plan docs, ADRs, issue lists, build/CI config, and
   source layout. Do not invent facts—cite actual files/PRs/issues.
3. Show me a concise ingestion plan first:
   - Phases (`phase:*`)
   - Hard/soft Constraints (`con:*`)
   - Architectural Decisions (`dec:*`)
   - Workstreams (`act:ws-*`) and leaf Actions (`act:*`) with priorities, acceptance criteria,
     and `DEPENDS_ON` edges
   - Key Artifacts (`art:*`) and open Findings (`fnd:*`)
4. After I approve the plan:
   - Seed Phases and Constraints into `.kg/events.jsonl` and replay them via `kg restore`.
   - Populate Actions, Artifacts, proposed Decisions, Findings, and typed edges via `kg batch`
     or `kg` CLI commands (auto-backing up to `.kg/`).
5. Run `kg audit --summary` and `kg brief --summary`, resolve any orphan/dangling warnings,
   and list all proposed Decisions (`dec:*`) that need my human `npm run approve` sign-off.
```

---

## 2. How to Model Your Project (Ontology & ID Conventions)

Use consistent ID prefixes so queries, diffs, and graphs stay clean and scannable:

| Node Label | ID Prefix | What Belongs Here |
|---|---|---|
| **`Phase`** | `phase:<slug>` | Sequential delivery milestones (`order: 0, 1, 2...`, status `completed \| active \| planned`, `exit_criteria`). Every top-level workstream or action should belong to one phase. |
| **`Constraint`** | `con:<slug>` | Non-negotiable engineering, security, or product rules (`severity: hard \| soft`, `status: active \| retired`). |
| **`Decision`** | `dec:<slug>` | Architectural Decision Records (ADRs) with `rationale`, `alternatives`, and optional `source_ref`. Agents create these as `proposed`; humans promote them to `accepted \| rejected \| deferred`. |
| **`Action`** | `act:ws-<slug>` (container) or `act:<slug>` (leaf) | Concrete work. Use `kind: "workstream"` for grouping containers, and `slice \| spike \| bug \| tech_debt \| gate_fix \| docs` for executable leaf tasks. `kg frontier` automatically distinguishes leaf tasks from containers. |
| **`Artifact`** | `art:<path-or-slug>` | Key packages, modules, docs, configs, or quality gates (`kind: file \| package \| sidecar \| doc \| spike_artifact \| gate`, `gate_status: pass \| fail \| unknown`). |
| **`Finding`** | `fnd:<slug>` | Empirical discoveries: benchmarks, risks, open questions, root causes, or spike results. Set `blocking: true` on open findings that must be resolved before the target action can proceed. |

### Edge Semantics
- `Action -[PART_OF]-> Phase` or `Action -[PART_OF]-> Action` (hierarchy; no cycles, at most one `Phase`)
- `Action -[DEPENDS_ON]-> Action` (execution order; drives `kg frontier` ready vs blocked; no cycles)
- `Action -[GOVERNED_BY]-> Decision | Constraint` (which rules/ADRs apply to this work)
- `Action -[IMPLEMENTS]-> Decision` (which action delivers an accepted ADR)
- `Action -[TOUCHES]-> Artifact` (`intent: create | modify | test | fix_gate`)
- `Finding -[DISCOVERED_IN]-> Action | Artifact` (links risks/benchmarks to their subject)
- `Action -[SUPERSEDES]-> Action` / `Decision -[SUPERSEDES]-> Decision` (never hard-delete—supersede instead)

---

## 3. Step-by-Step Ingestion Procedure

### Step A — Initialize `.kg/` in the Target Project

```bash
cd /path/to/your-project
export KG_ACTOR=agent:antigravity    # or human:<your-name> / agent:copilot
kg health                            # confirm server is reachable
kg init my_project                   # creates .kg/config.json, .kg/events.jsonl, .kg/snapshot.json
```

### Step B — Seed `Phase` and `Constraint` Nodes (via `.kg/events.jsonl` + `kg restore`)

`upsert_phase` and `upsert_constraint` are event-log operations validated by `GraphEventSchema`. When starting from an empty graph (`seq: 0`), write your initial `Phase` and `Constraint` events to `.kg/events.jsonl` (one JSON object per line, gap-free `seq: 1..N`) and fast-forward them into FalkorDB with `kg restore`:

```jsonl
{"seq":1,"ts":"2026-01-01T00:00:01.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_phase","rationale":"Seed Phase 0 foundation","payload":{"id":"phase:foundation","name":"Phase 0 — Foundation","order":0,"status":"completed","exit_criteria":["Core architecture and CI pipeline green"]}}
{"seq":2,"ts":"2026-01-01T00:00:02.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_phase","rationale":"Seed Phase 1 MVP","payload":{"id":"phase:mvp","name":"Phase 1 — MVP","order":1,"status":"active","exit_criteria":["End-to-end user workflow shipped and tested"]}}
{"seq":3,"ts":"2026-01-01T00:00:03.000Z","graph":"my_project","actor":"cli:seed-my_project","op":"upsert_constraint","rationale":"Seed security constraint","payload":{"id":"con:no-plaintext-secrets","title":"No plaintext secrets in repo","rule":"Never commit API keys, tokens, or credentials to git.","severity":"hard","status":"active"}}
```

Replay those seed events into FalkorDB and refresh `.kg/snapshot.json`:

```bash
kg restore
kg backup
```

> **Note:** HTTP `kg restore` safely allows fast-forwarding from `seq: 0` as long as there are **no `approve_decision` events** in the file (human approvals remain gated behind the host CLI `npm run approve` / `npm run restore`).

### Step C — Populate Workstreams, Actions, Artifacts, Decisions, Findings & Edges

Use `kg batch` (or individual `kg` commands with `--stdin` / `--dry-run`) to populate the rest of the graph. Every write automatically updates `.kg/events.jsonl` and `.kg/snapshot.json`:

```bash
kg batch --stdin <<'EOF'
[
  {
    "tool": "upsert_action",
    "args": {
      "id": "act:ws-auth",
      "title": "Workstream: Authentication & Session Management",
      "kind": "workstream",
      "priority": "p0",
      "status": "open",
      "phase_id": "phase:mvp",
      "rationale": "Group authentication slices under MVP"
    }
  },
  {
    "tool": "upsert_action",
    "args": {
      "id": "act:auth-login",
      "title": "Implement email/password login endpoint",
      "kind": "slice",
      "priority": "p0",
      "status": "open",
      "phase_id": "phase:mvp",
      "parent_id": "act:ws-auth",
      "acceptance_criteria": ["Returns HTTP 200 + session cookie", "Rejects invalid passwords with 401"],
      "rationale": "First executable auth slice"
    }
  },
  {
    "tool": "upsert_artifact",
    "args": {
      "id": "art:src/auth",
      "path": "src/auth",
      "kind": "package",
      "gate_status": "unknown",
      "summary": "Authentication module",
      "rationale": "Track auth package artifact"
    }
  },
  {
    "tool": "propose_decision",
    "args": {
      "id": "dec:session-cookies",
      "title": "Use HttpOnly session cookies instead of localStorage JWTs",
      "decision_rationale": "Mitigates XSS token exfiltration while keeping server revocation simple.",
      "alternatives": ["JWT in localStorage", "Opaque bearer token in sessionStorage"],
      "rationale": "Record auth session storage ADR for human review"
    }
  },
  {
    "tool": "link_nodes",
    "args": {
      "src": "act:auth-login",
      "relation": "TOUCHES",
      "dst": "art:src/auth",
      "intent": "create",
      "rationale": "Link auth slice to auth module"
    }
  },
  {
    "tool": "link_nodes",
    "args": {
      "src": "act:auth-login",
      "relation": "GOVERNED_BY",
      "dst": "con:no-plaintext-secrets",
      "rationale": "Auth implementation must follow secret hygiene constraint"
    }
  }
]
EOF
```

### Step D — Optional: Auto-Ingest Repo Files & Quality Gates

If you want to automatically register key files, configs, workflows, and `.playbook/` gate status as `Artifact` nodes, run from your `locally_hosted_kg` checkout:

```bash
npm run sync:artifacts -- my_project --repo /path/to/your-project
cd /path/to/your-project && kg backup
```

### Step E — Audit, Approve ADRs & Commit `.kg/`

```bash
# Check for orphan actions, missing phase links, stale tasks, or open blockers
kg audit --summary
kg brief --summary
```

Review any proposed ADRs (`kg decisions --summary`) and promote the ones you agree with from your `locally_hosted_kg` checkout:

```bash
npm run approve -- my_project dec:session-cookies --note "Confirmed HttpOnly cookies for MVP"
cd /path/to/your-project && kg backup
```

Finally, commit `.kg/config.json`, `.kg/events.jsonl`, and `.kg/snapshot.json` into your project repository!

> **Using a different IDE or harness (Claude Code, Codex, Cursor, Copilot, Windsurf, etc.)?**
> - Set `KG_ACTOR=agent:<harness>` (or pass `-a agent:<harness>`) so the event log records which agent authored each change.
> - Prefer `kg batch --stdin` (or `--input -`) over complex inline flags so payloads work identically in PowerShell and Bash.
> - If your harness writes via **direct HTTP MCP** instead of `kg`, run `kg backup` afterward (or keep the Windows KG tray / `kg watch` running) so `.kg/` mirrors the MCP writes.
> - See [`README.md` Step 4](../README.md#step-4-connect-any-ide-or-ai-coding-harness) for `KG_SKILL_DIR` / `-SkillDir` overrides and all harness caveats.

---

## 4. Troubleshooting Common Ingestion Errors

| Error / Symptom | Cause | Fix |
|---|---|---|
| Exit code `3` (`SERVER_UNREACHABLE`) | Docker KG stack is stopped or `KG_URL` is wrong | Start Docker / Windows KG tray (`docker compose up -d`), then re-run `kg health`. |
| `EVIDENCE_REQUIRED` | Tried to mark an `Action` as `done` without non-empty `--evidence` | Pass `-e "PR #N merged, tests green"` (or `"evidence": "..."` in JSON). |
| `CYCLE_DETECTED` | `DEPENDS_ON` or `PART_OF` edge creates a loop | Inspect neighbors with `kg subgraph <id> --depth 2` and fix direction (`dependent DEPENDS_ON prerequisite`). |
| `APPROVAL_RESTORE_FORBIDDEN` | HTTP `kg restore` encountered new `approve_decision` events (e.g., fresh FalkorDB volume) | Run the human-only host CLI once: `npm run restore -- <graph> /path/to/.kg/events.jsonl`. |
| `EMPTY_RESTORE_FORBIDDEN` | Attempted to restore an empty `events.jsonl` over a populated graph | Run `kg backup` to pull from server, or use `npm run clear -- <graph> --confirm <graph>` to wipe intentionally. |
| `kg audit` reports orphan actions | Action is not linked to a `Phase` or parent `Action` | Pass `--phase-id phase:<slug>` or link with `kg link act:<id> PART_OF phase:<slug> -r "Assign phase"`. |
