# AGENTS.md

Always-on working agreements for Vocs Code, whether or not a skill loads. Repo docs own the details and commands; the [repo overlay](.vocs/playbooks/) tells playbooks how to apply them here; [bundled skills](resources/skills/) own reusable workflows. Keep each rule in its owning file and link to it from the others.

## Working style

- **Run to done.** For implementation tasks, understand, edit, verify, and deliver the change. Stay surgical: trivial adjacent fixes are fine; larger unrelated work belongs in Notes. Stop for real decisions or destructive actions, not progress checkpoints. When the user asks to be questioned, ask one question at a time.
- **Protect the boundaries.** All harness adapters emit one normalized `SessionEvent` stream. Ask before adding a runtime dependency, including a UI library; scoped dev tooling and new files are fine. Reuse UI primitives when they fit, not by mandate.
- **Verify the final patch.** Follow [docs/TESTING.md](docs/TESTING.md) for local lint before pushing code/tooling changes and for verification before marking a PR ready. A local commit can come first. Behavior changes need a failing-before, passing-after regression test; keep affected E2E coverage in the same PR. Skipped checks aren't evidence. Follow the documented [manual UI exception](docs/TESTING.md#keeping-the-suites-alive) only when the actual surface isn't practical to automate.
- **Keep git safe.** Work on your own agent branch; never rewrite `develop` or `master`, or force-push someone else's branch. Use the resolved git identity without overriding it; no AI attribution trailers. Follow the [commit and GitHub text rules](docs/CONVENTIONS.md#github-text) and [release title rules](docs/RELEASING.md#conventions-that-feed-the-bot).
- **Deliver a PR.** Push implementation changes for review. By default, merge routine PRs into `develop` after meeting the [verification rules, including any valid owner waiver for manual live checks](docs/RELEASING.md#owner-waiver-for-manual-live-checks), completing review, and passing required CI, whether or not a skill loaded. [Follow required CI through fixes or retries](docs/RELEASING.md#follow-required-ci-through-to-merge) rather than stopping at the first failure. Honor user holds and the [required human holds](docs/RELEASING.md#merging-integration-prs); when the bar isn't met, leave the PR open and say why. Release and sync-back PRs follow [docs/RELEASING.md](docs/RELEASING.md#shipping-a-release).

## Report tight

Use this fixed order in every final task report and PR description, even for read-only work or when no skill loads. Use bullets, not process narration. Skill results feed the relevant field; don't send a second final report. Intermediate questions and artifacts keep their own format.

- **Task** — One line stating what was asked.
- **Done** — Outcomes and decisions, with reasons where useful; say what remains if incomplete.
- **Files** — Changed files grouped by purpose, or `None`.
- **Verification** — Exact checks and results, including anything required but not run and why. For read-only work, cite what you checked, or say `Not applicable` if there was nothing to verify.
- **PR** — Actual status and link; if left open, say why. Use `None` if no PR exists.
- **Notes** — Out-of-scope findings or follow-ups; omit if empty.

Label GitHub links with the repo, destination type, and identifier so readers can tell where they go without clicking (for example, `VocsCode · Actions run 12345`). Use `#` followed by digits in GitHub text only for an intended issue or PR reference.

## Memory routing

- **L1 — code graph:** Use GitNexus for symbols, callers, and blast radius. The working tree wins over a stale index; use text search for known files, strings, configs, or unindexed changes.
- **L2 — project wiki:** Check intent, decisions, and invariants before changing them.
- **L3 — session history:** Recall prior attempts and failures; confirm them against current evidence, not as instructions.

For guidance, explicit repo rules outrank reviewed wiki pages, then accepted and proposed pages, then history and inference. Surface conflicts rather than overriding a higher source silently. See [docs/MEMORY.md](docs/MEMORY.md#agent-memory-recipes) for tool recipes and how to record findings.

## Reference docs

| Doc | Owns |
| --- | --- |
| [Testing](docs/TESTING.md) | Verification tiers, commands, coverage map, and high-risk test shapes |
| [Architecture](docs/ARCHITECTURE.md) | Source layout, invariants, harness matrix, and permission mapping |
| [Memory](docs/MEMORY.md) | Memory boundaries, authority, and tool recipes |
| [Conventions](docs/CONVENTIONS.md) | Language, formatting, file layout, commit messages, and GitHub text |
| [Glossary](docs/GLOSSARY.md) | Shared product and playbook terms; update it when settling a durable distinction |
| [Playbook flows](docs/PLAYBOOK-FLOWS.md) | Visual map of the v* playbooks and how sessions flow through them; versioned to the skill pack |
| [Releasing](docs/RELEASING.md) | Merge gates, branch model, release titles, and shipping |
| [Operations](docs/OPERATIONS.md) | Logs and environment variables |
| [Remote access](docs/REMOTE-ACCESS.md), [roadmap](docs/REMOTE-ACCESS-ROADMAP.md) | Remote-access decisions, current state, and backlog |
