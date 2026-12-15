# AGENTS.md

Working agreements for Vocs Code. Follow the diagnostics from typecheck, lint and the repository checks for mechanical rules.

- **Run to done.** Understand, edit, verify and deliver. Stay surgical: trivial adjacent fixes are fine, larger unrelated work goes in Notes. Stop for real decisions or destructive actions, not progress checkpoints. When asked to be questioned, ask one question at a time.
- **One event stream.** Every harness adapter emits the same normalized `SessionEvent` stream. Represent a capability difference honestly in that stream instead of special-casing a harness in the renderer.
- **Runtime dependencies.** Ask the owner before adding one, including a UI library. Updating an allowlist isn't approval.
- **Prove behaviour.** A behaviour change needs a regression test that fails before and passes after, plus the affected E2E coverage in the same PR. A skipped or empty run is not evidence. `vstack plan` (against [`.vstack/policy.json`](.vstack/policy.json)) selects checks. For ordinary `develop` PRs use the [develop checklist](.vstack/merge.md#develop-checklist) instead of requiring a signed `vstack gate` pass. This target-specific rule takes precedence over generic playbook verdict requirements; the target base's policy governs, never the proposed change. Keep `master` and releases strict.
- **Keep git safe.** Work on your own branch, never force-push someone else's, and commit under the resolved git identity.
- **Deliver a PR.** Push for review and, by default, merge routine PRs into `develop` once verification, review and required CI pass; follow a red check through fixes instead of stopping at it. Honor user holds, and stop for owner ambiguity, destructive changes and redesigns. When the bar isn't met, leave the PR open and say why.

## Report tight

End every task, and write every PR description, as these bullets in this order:

- **Task** — one line stating what was asked.
- **Done** — outcomes and decisions; what remains if incomplete.
- **Files** — changed files grouped by purpose, or `None`.
- **Verification** — exact checks and results, including anything required but not run and why.
- **PR** — status and link; if left open, why. `None` if there is no PR.
- **Notes** — out-of-scope findings or follow-ups; omit if empty.

Label GitHub links with repo, destination type and identifier (`VocsCode · Actions run 12345`).

## Memory routing

Use GitNexus for symbols, callers and blast radius (the working tree wins over a stale index), the project wiki for intent and invariants before changing them, and session history for prior attempts, checked against current evidence. Explicit repo rules outrank wiki pages, which outrank history and inference.

## Reference

[Testing](docs/TESTING.md) · [Architecture](docs/ARCHITECTURE.md) · [Conventions](docs/CONVENTIONS.md) · [Glossary](docs/GLOSSARY.md) · [Releasing and merge holds](docs/RELEASING.md#merging-integration-prs) · [Memory](docs/MEMORY.md) · [Operations](docs/OPERATIONS.md) · [Relay connection](docs/RELAY.md) · [Remote access record](docs/REMOTE-ACCESS.md) · [playbook overlay](.vstack/)
