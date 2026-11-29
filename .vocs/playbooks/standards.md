# Standards — Vocs Code

The Standards reviewer reads, in this order of authority:

1. [AGENTS.md](../../AGENTS.md) — always-on rules and the fixed final report format.
2. [docs/ARCHITECTURE.md](../../docs/ARCHITECTURE.md) — layering and invariants. The big one: all
   harness adapters emit one normalized `SessionEvent` stream; keep it that way.
3. [docs/TESTING.md](../../docs/TESTING.md) — coverage rules for high-risk paths.
4. [docs/CONVENTIONS.md](../../docs/CONVENTIONS.md) — language, formatting, file layout, commit
   messages, GitHub text, what never gets committed.
5. [docs/RELEASING.md](../../docs/RELEASING.md#merging-integration-prs) — review, CI and human holds.
6. The project wiki (`knowledge_search` / `knowledge_read`) for decisions and invariants the docs
   don't spell out; a human-reviewed page outranks an accepted one.

Use the [Vocs Code glossary](../../docs/GLOSSARY.md) to align terminology across phases. It defines
terms, not behavior; the task owner updates it when work settles a durable distinction.

Specs live in `docs/specs/<YYYY-MM-DD>-<slug>.md`.

Repo-specific review flags (always report by name):
- a new runtime dependency (needs the user's approval per AGENTS.md);
- any change to permission gating or secrets handling (also a [merge hold](../../docs/RELEASING.md#merging-integration-prs));
- a `#` followed by digits in a commit message or PR text that doesn't mean that issue/PR;
- a repeatable consistency or determinism issue that tooling didn't catch — end the finding with
  `Lint candidate: <oxlint rule, static-budget metric, or lint-suggest check>` (or `Lint candidate: none`)
  so recurring manual review comments graduate into automated checks.
