# Vocs Code retro: correctness, verification and consistency

Status: approved order · 2026-11-29

A retro of the repo itself, gathered from four independent reads (static checks, the test and
verification system, code structure, and process history over PR 492–719 and 500 CI runs).
Fixes are ordered the vretro way: structure first, then automated checks, then tests, docs last.
Architecture work (tier 5) goes through `varchitect` and a grill with the owner before it is
specced.

## Findings

**Healthy:** `tsc` clean across five projects; no `any`, `@ts-ignore` or `@ts-expect-error` in
production code; no import cycles; layering holds (enforced by the dual node/web tsconfigs); CI
green at every merge since the develop ruleset; skip guards and the E2E inventory work.

**Gaps:**

| Area | Evidence |
| --- | --- |
| Develop gate too thin | 85 of 410 test files and no Windows E2E on develop. 13 commits passed develop and failed the release tier on the same SHA; 5 of the last 8 ship PRs failed first time; develop E2E was broken Nov 19–22 unnoticed. |
| Static checks | No linter, formatter, git hooks, dead-code or layering check. `noUnusedLocals` is `false`; 21 exports referenced nowhere; 742 `void` fire-and-forget calls unchecked; 25 `eslint-disable` comments inert. |
| Rules only in prose | ~170 rules across AGENTS.md and docs plus ~60 memory gotchas; ~6 enforced. "Fails before the fix", "E2E upkeep ships with the change" and high-risk test shapes are unchecked; 123 of the 176 tests TESTING.md names are outside the PR allowlist. |
| Correctness bugs | `SessionStore.rewriteTranscript` truncates `transcript.jsonl` in place; `desktop:setFocus` is owner-gated in `ipc.ts` but not in `handlers.ts`; `shared-skills.css` is unlayered and beats every theme layer; `util/fs.ts isSubPath` and `knowledge/store.ts` reject a child named `..foo`. |
| Structure | Owner gating in seven hand-kept lists; seven adapters re-implement lifecycle with no shared contract test (cursor and native have no turn-state tests); `SessionManager` 2,461 lines and 101 commits; 9 path-containment copies, 7 frontmatter parsers, 7 atomic-write implementations, 4 diverging harness-home resolvers. |
| Test blind spots | 8 Windows-only test files run nowhere; tests registered inside `if (win32)` dodge the skip guard; 26 local E2E launch helpers and 19 fixed sleeps; no coverage measured; 180 s unit timeout. |
| Local friction | ripgrep test failure re-diagnosed in 16+ sessions; ~9 npm-install gutting incidents; stale `out/` for E2E; worktree disk exhaustion. |

## Plan

| Id | Tier | Change | Level | Status |
| --- | --- | --- | --- | --- |
| T1.1 | 1 | Atomic `rewriteTranscript` (and `writeBlob`, app instructions, audit log, `.mcp.json`) via `util/fs` helpers; a test that bans raw `fs.writeFile` in store modules (allowlist) | structure + test | done (PR 723) |
| T1.2 | 1 | One `util/paths.ts` (`isWithin` with explicit root semantics, `pathKey`, `samePath`) replacing the copies; fixes the `..foo` bug; Windows + POSIX table tests | structure | done (PR 725) |
| T1.3 | 1 | CSS layer test globs every renderer `.css`; `shared-skills.css` (and any other unlayered sheet) wrapped in a layer | test + fix | done (PR 726) |
| T1.4 | 1 | One harness-home resolver (env, trim, tilde) for Claude, Codex, Pi; fixes `CODEX_HOME` in `mcp/file.ts`, untrimmed `CLAUDE_CONFIG_DIR` in `runtime.ts`, no tilde in `chat-import.ts` | structure | done (PR 729) |
| T2.1 | 2 | Release-tier offline suite and Windows E2E run on every push to develop (non-blocking); a failure opens or updates one tracking issue | automated check | done (PR 722) |
| T2.2 | 2 | PR job runs the allowlist plus the diff's affected tests (`vitest --changed origin/develop`), capped, full-run fallback | automated check | done (PR 724) |
| T2.3 | 2 | `test-inventory` bans tests registered inside an `if`; the windows-offline list is derived from platform gates | test | done (PR 730) |
| T2.4 | 2 | ripgrep test resolves the bundled `rg`; `.npmrc include=dev`; `e2e-guard` refuses a stale `out/` | structure | done (PR 728) |
| T3.1 | 3 | tsconfig: `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noImplicitOverride`, `verbatimModuleSyntax` everywhere; `noFallthroughCasesInSwitch` in relay; relay `include` glob | automated check | done (PR 731) |
| T3.2 | 3 | `.gitattributes` (`* text=auto eol=lf`) and `.editorconfig`; renormalise | structure | done (PR 733) |
| T3.3 | 3 | `scripts/static-budget.mjs` (escape-hatch ceilings that only go down) and `scripts/check-imports.mjs` (no cycles, layer rules) in the CI gate | automated check | done (PR 734) |
| T3.4 | 3 | `noUncheckedIndexedAccess` ratchet: baseline file, only new errors fail | automated check | done (PR 736) |
| T4 | 4 | Type-aware ESLint, knip, a formatter, coverage — new dev dependencies: ask the owner first | automated check | ask |
| T5 | 5 | Channel-policy table, adapter conformance suite, `SessionManager` split, shared frontmatter parser — via `varchitect` and an owner grill | structure | varchitect |
| P | — | PR-text lint (title, stray `#N`, co-author trailers); release sync into develop automated; UI taste approved from screenshots before merge | automated check | later |

Each slice is one PR into `develop` under the repo's merge policy (`.vocs/playbooks/merge.md`).
