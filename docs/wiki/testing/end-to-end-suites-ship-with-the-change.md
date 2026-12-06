---
id: testing/end-to-end-suites-ship-with-the-change
title: End-to-end suites ship with the change
kind: testing
status: current
scope: repo
confidence: medium
claim: "Any change touching a user-visible flow ships with the Electron end-to-end suite that covers it, in the same PR, and a suite reporting 'skipped' counts as a failure."
keywords: [E2E, Electron, no-provider, test:e2e:ci, skipped, selectors, restart, terminal continuity, suites]
sources:
  - type: file
    ref: AGENTS.md
    note: "E2E discipline, same-PR upkeep, selector rules, restart and terminal continuity claims"
  - type: file
    ref: docs/ARCHITECTURE.md
    note: "tests directory note: unit/format offline, smoke and e2e opt-in"
anchors:
  - file: tests/e2e-ui.ts
related:
  - Verification bar and change discipline
  - Sessions are the unit of work
created_at: 2026-09-14T11:39:57.823Z
updated_at: 2026-09-14T12:32:41.536Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.535Z
---
Unit, format and review-fix tests run offline, but UI and session work is only considered verified after the relevant no-provider Electron suite runs against a real `npm run build`. The CI entry point runs all eight suites and fails if any of them reports *skipped* — the count matters, not just the exit code.

The upkeep rule is the part people get wrong: **E2E upkeep ships with the change, never as a follow-up.** If a task adds, renames, moves or removes anything a suite drives — an entry point, a control, a panel, an entire flow — the matching suite is added or updated in the same PR, and the PR is neither opened nor merged until it passes. A new user-visible flow that no suite covers needs a new suite; "the existing suites still pass" is not coverage when the feature they should cover is untested.

Selectors are part of the contract: enter through roles, labels or `data-testid`, never layout-dependent CSS. Shared steps belong in the shared test helper rather than being duplicated per suite — duplicated entry steps are exactly how one sidebar change once broke four suites at once.

Some claims need more than a renderer reload. A restart claim requires quitting and relaunching Electron with the same `VOCS_CODE_USER_DATA`, then checking exact transcript and configuration state; a renderer reload alone proves only that the renderer reattached. Terminal continuity means retained output/state *and* a successful post-reload command, not merely the right number of tabs.

