---
id: convention/verification-bar-and-change-discipline
title: Verification bar and change discipline
kind: convention
status: current
scope: repo
confidence: medium
claim: "Every change must pass typecheck, tests and build, plus a regression test that fails before the fix and passes after, while the diff stays surgical."
keywords: [verification, typecheck, regression test, coverage, surgical scope, dependencies, working agreements]
sources:
  - type: file
    ref: AGENTS.md
    note: "verification bar, regression coverage, high-risk paths, scope and dependency rules"
  - type: file
    ref: CLAUDE.md
    note: imports AGENTS.md so the same agreements apply to Claude Code
anchors:
  - file: AGENTS.md
  - file: CLAUDE.md
related:
  - End-to-end suites ship with the change
  - From agent branch to signed installer
  - Permission modes are per session and enforced at dispatch
created_at: 2026-09-14T11:39:57.811Z
updated_at: 2026-09-14T12:32:41.497Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.496Z
---
The working agreement for anyone (human or agent) touching this repo is deliberately strict, because a desktop app spanning seven agent engines has many ways to look fine while being broken.

**The bar.** A change is not done until `npm run typecheck`, `npm test` and `npm run build` pass, followed by the narrowest relevant integration tier. A skipped suite is not verification: confirm the requested tests actually executed, and report unavailable runtimes, credentials or platforms instead of silently accepting skips. Never stub a live suite into passing.

**Regression coverage.** Behavior changes need a test that fails before the fix and passes after it. Assert user-visible outcomes and production boundaries, not helper return values or implementation details; an assertion hidden in `.catch()` is invalid because unexpected success can pass it. Where duplication, retries or partial writes are risks, prefer exact terminal states and counts over "something happened".

**High-risk paths have named shapes.** Session lifecycle uses a scripted/fake adapter with the real session manager and store. Permission changes are proven by dispatch, so a denied operation demonstrably never executes. IPC changes exercise the registered handler with mocked privileged dependencies. Persistence changes include failure injection and recovery. Adapter changes cover normalized events, completion/error, cancellation and resume.

**Discipline.** Work to done — understand, edit, verify, commit on your own agent branch — and only stop for a real fork in the road (ambiguous requirement, destructive action, new dependency). Stay surgical: fix trivial adjacent problems inline, report anything larger as a note rather than expanding the diff. Never add a runtime dependency without asking first. UI reuse is not mandated: the existing primitives and CSS variables are available, not required.

