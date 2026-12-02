# GitHub Copilot Instructions — `repo_graphs`

Use the self-updating **`kg`** CLI to interact with the local Knowledge Graph (`http://127.0.0.1:8787`). See [AGENTS.md](../AGENTS.md) for the full command reference and repository conventions.

## Quick Start

```bash
export KG_ACTOR=agent:copilot
kg brief --summary                  # 1-shot: health + ready/in-progress frontier + pending ADRs + audit
```

- **Install `kg` if missing:**
  - Windows: `powershell -ExecutionPolicy Bypass -File scripts\windows\install-kg-cli.ps1`
  - Linux / macOS / WSL: `bash scripts/install-kg.sh` (or `curl -fsSL http://127.0.0.1:8787/cli/kg.mjs -o ~/.local/bin/kg && chmod +x ~/.local/bin/kg`)
- **Output modes:** `kg` outputs compact single-line JSON in non-TTY shells. Pass `--summary` for scannable text or `--fields a,b,c` to filter fields.
- **Discovery:** Run `kg tools` and `kg schema <tool>` to inspect live server tools and exact required flags.

## Core Workflow

1. **Orient:** `kg brief --summary` or `kg frontier --summary`, then `kg context <action_id>`.
2. **Start work:** `kg set-status <action_id> in_progress -r "Starting implementation"`
3. **Inspect decisions & history:** `kg decisions`, `kg history <id>`, `kg search <keyword>`, `kg audit --summary`.
4. **Complete work (evidence required):** `kg set-status <action_id> done -e "PR #N merged, tests pass" -r "Completed slice"`
5. **Complex payloads:** Pass `--input '{...}'` or pipe JSON with `--stdin` (preview safely with `--dry-run`).
6. **Batch calls:** `kg batch --input '[{"tool":"frontier","args":{"limit":5}},{"tool":"decisions"}]'`

## Guardrails

- Never hard-delete nodes; use `supersede-action`, `set-status ... obsolete|deferred`, or `resolve-finding`.
- Decisions created via `propose-decision` remain `proposed` until explicitly approved by a human (`npm run approve`).
- Before committing code changes in this repo, run `npm run build && npm run gates` (ESLint `max-warnings 0`, `<= 2%` duplication, invariants, `>= 90%` coverage, CRAP `<= 6`, Stryker `>= 80%`).
- If `kg` exits with code `3` (`SERVER_UNREACHABLE`), the local KG service is offline; read `.kg/snapshot.json` (or `graphs/<project>/snapshot.json`) for read-only context.
