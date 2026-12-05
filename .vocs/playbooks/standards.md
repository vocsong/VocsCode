# Standards — Vocs Code

The Standards reviewer reads [AGENTS.md](../../AGENTS.md) and the docs in its Reference table, in that order of authority, then the project wiki (`knowledge_search` / `knowledge_read`) for decisions the docs don't spell out. Terms come from the [glossary](../../docs/GLOSSARY.md).

Always report by name:

- any added runtime dependency, with the owner's approval or a finding that it's missing;
- any change to permission gating or secrets handling (also a [merge hold](../../docs/RELEASING.md#merging-integration-prs));
- a repeatable consistency or determinism issue that tooling didn't catch: end the finding with `Lint candidate: <oxlint rule, static-budget metric, or lint-suggest check>` or `Lint candidate: none`.
