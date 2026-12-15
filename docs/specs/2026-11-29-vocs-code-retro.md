# Vocs Code retro: remaining work

Status: tiers 1–3 done (PRs 722–736); type-aware linting from tier 4 shipped as Oxlint · retro of 2026-11-29

**Finding still open — rules only in prose** (counted 2026-11-29): ~170 rules across AGENTS.md and docs plus ~60 memory gotchas; ~6 enforced. "Fails before the fix", "E2E upkeep ships with the change" and high-risk test shapes are unchecked; 123 of the 176 tests TESTING.md names are outside the PR allowlist.

| Id | Tier | Change | Level | Status |
| --- | --- | --- | --- | --- |
| T4 | 4 | knip, a formatter, coverage — new dev dependencies: ask the owner first | automated check | ask |
| T5 | 5 | Channel-policy table, adapter conformance suite, `SessionManager` split, shared frontmatter parser — via `varchitect` and an owner grill | structure | varchitect |
| P | — | PR-text lint (title, stray `#N`, co-author trailers); release sync into develop automated; UI taste approved from screenshots before merge | automated check | later |
