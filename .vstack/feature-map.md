# Feature map — Vocs Code

L0, L1, and L3 formal checks are owned by [`.vstack/policy.json`](policy.json). Plan and verify a diff against the protected `origin/develop` merge base with `vstack plan` / `vstack verify` (or `vverify`'s `engine.mjs`). For fails-before proof use `vstack replay`.

## L2 runtime recipes (Electron E2E and live suites)

Run affected no-provider Electron suites with `node scripts/e2e-guard.mjs <suite>` against the same checkout's `npm run build` output. Every suite is listed in [TESTING.md](../docs/TESTING.md#which-suite-a-change-must-keep-passing):

| Surface | Paths | L2 command |
| --- | --- | --- |
| Session view & skill sync | `src/renderer/**/{Header,Composer,Sidebar,Welcome,SessionPanes,SkillsView,SkillPackControls}.tsx`, `src/main/{skill-pack*,shared-skills,harness-setup}.ts` | `node scripts/e2e-guard.mjs tests/e2e.session-view.test.ts` |
| Terminal & session lifecycle | `src/main/terminal.ts`, `src/main/session-manager.ts`, `src/renderer/src/terminal/**` | `node scripts/e2e-guard.mjs tests/e2e.terminal.test.ts` |
| Themes & UI modes | `src/renderer/**/styles/**`, `src/shared/{themes,ui-modes}.ts` | `node scripts/e2e-guard.mjs tests/e2e.themes.test.ts` and `tests/e2e.ui-modes.test.ts` |
| Processes panel | `src/main/process-*.ts`, `src/renderer/**/ProcessesTab.tsx` | `node scripts/e2e-guard.mjs tests/e2e.processes.test.ts` |
| Files & search | `src/main/{search,workspace-files}.ts`, `src/renderer/**/{FilePreviewPane,FileSourceEditor,SearchModal}.tsx` | `node scripts/e2e-guard.mjs tests/e2e.files.test.ts` |
| Git panel | `src/main/git/**`, `src/renderer/**/components/git/**` | `node scripts/e2e-guard.mjs tests/e2e.git.test.ts` |
| Knowledge & memory | `src/main/{knowledge,intelligence}/**`, `resources/mcp/vocs-memory.mjs` | `node scripts/e2e-guard.mjs tests/e2e.knowledge.test.ts` |
| Remote access & web dashboard | `src/main/remote/**`, `src/main/control/**`, `src/web/**`, `relay/src/**` | `node scripts/e2e-guard.mjs tests/e2e.remote.test.ts` and `tests/e2e.web-dashboard.test.ts` |
| Account, Hub & OAuth | `src/main/{vocs-account*,vocs-hub,secrets}.ts`, `src/main/mcp/oauth.ts` | `node scripts/e2e-guard.mjs tests/e2e.vocs-account.test.ts` |
| Harness setup, models & vision | `src/main/harness-setup.ts`, `src/renderer/**/{OnboardingWizard,HarnessSetup,ModelPicker}.tsx` | `node scripts/e2e-guard.mjs tests/e2e.harness-setup.test.ts`, `tests/e2e.models.test.ts`, `tests/e2e.vision.test.ts` |
| Transcript, approvals & Antigravity | `src/renderer/**/{Transcript,ApprovalCard}.tsx`, `src/main/harness/{antigravity,permissions}.ts` | `node scripts/e2e-guard.mjs tests/e2e.transcript.test.ts` and `tests/e2e.antigravity-turn.test.ts` |
| Pi settings, goals, subagents, doctor, commands, layout, sounds, typography, dictation, split, context menus, instructions | See [TESTING.md](../docs/TESTING.md#which-suite-a-change-must-keep-passing) | `node scripts/e2e-guard.mjs tests/e2e.<area>.test.ts` |

## Live & opt-in suites (stand-in or owner-gated)

- **Live Electron lifecycle:** `HARNESS_E2E=1 HARNESS_E2E_HARNESS=<adapter> npm run test:e2e` (requires provider credit).
- **Live harness smoke:** `HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=<adapter> npm run test:smoke` (requires logged-in runtime + provider credit).
- **Real Pi integration / Vesta:** `VOCS_CODE_PI_INTEGRATION=1` with installed Pi (see [TESTING.md](../docs/TESTING.md#which-suite-a-change-must-keep-passing)).
- **Packaged auto-update smoke:** `npm run dist:dir -- --publish never` + `node scripts/e2e-guard.mjs tests/e2e.update.test.ts` with `HARNESS_E2E_EXE`.
- **Deployed relay checks:** after an authorized relay deploy, the [live verification checklist](../docs/RELAY.md#live-verification).

## Additional verification notes

- **Uncertain scope or a shared contract:** run `npm run test:changed` ([develop verification](../docs/TESTING.md#before-marking-a-develop-pr-ready-for-review)).
- **Performance claims:** need a measurement matching `vverify/benchmark.md` (for Knowledge, `node scripts/benchmark-knowledge.mjs`).
- **High-risk areas** (blast-radius pass in review): session lifecycle, permission gating, IPC handlers, persistence, harness adapters. Their required test shapes are in [TESTING.md](../docs/TESTING.md#coverage-rules-for-high-risk-paths).
- **L3 formal suites:** registered as `formal.*` checks in [`.vstack/policy.json`](policy.json); each test header states what it leaves out. Candidates in priority order: wider session lifecycle coverage (startup failures, disposal races, app restart), then permission gating (a denied operation never executes).
