# Vocs playbooks

Status: shipped (PRs 719 and 735), except the three items under "Not built" · spec of 2026-11-29

The bundled `v*` skills in `resources/skills/` now own how the playbooks behave. This file keeps the sync decisions the code cites, what is still unbuilt, and what v1 left out.

## Sync decisions

- **Decision 7.** Hybrid delivery, kept in sync: Vocs Code is the source of truth and syncs the skills into the Claude, Codex and Pi skill folders. Cursor, ACP and native sessions get a short playbook index in the app instructions that points at the skill files.
- **Decision 8.** Sync never clobbers edits. Untouched copies update automatically; a copy edited outside the app is flagged "modified locally" with a diff and three choices: keep mine, reset to default, save mine as a personal override.
- **Decision 34.** Sync is on by default and announced: a one-time notice says what was added where, and a per-harness switch on the Skills page turns it off (removing untouched copies).

## Not built

- The "modified locally" diff with keep/reset/save-as-override (decision 8).
- The playbook index for Cursor, ACP and native sessions (decision 7).
- The retro nudge: read run records; nudge after a batch of runs.

## Out of scope (v1)

Playbooks beyond the four (investigation, perf, release, docs) until a retrospective asks for them; personas; telemetry; deploy and canary steps; a bundled browser daemon (Cua already covers browser driving); GitHub-issue-based specs.
