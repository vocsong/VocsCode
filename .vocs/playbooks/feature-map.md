# Feature map — Vocs Code

Source of truth for *which* tests and suites cover an area is
[docs/TESTING.md](../../docs/TESTING.md) — this map only says which **layers** are required and
how to run them. Don't copy rows from TESTING.md here; point at it.

## Layers by change type

| Change | Layers | How |
| --- | --- | --- |
| Prose-only docs (not shipped as an app resource or fixture) | L0 | Review the diff; run any tests that read the edited docs. |
| Markdown shipped as an app resource (`resources/**`) or a test fixture | L0 L1 | Not prose-only: run the tests that read it. For `resources/skills/v*`, the TESTING.md row "Bundled v* playbook skills" lists them; editing any v* file also means bumping `SKILL_PACK_VERSION` and `SKILL_PACK_HASH` in `src/main/skill-pack-bundle.ts` for a released pack, or installed copies never update. |
| Contained code change | L0 L1 (+L2 if user-visible) | L1: the new/edited tests plus the named tests for the area from TESTING.md ["Which suite a change must keep passing"](../../docs/TESTING.md#which-suite-a-change-must-keep-passing), run together: `npx vitest run tests/<file>.test.ts …`. |
| Shared contract, uncertain scope, toolchain | L0 L1 (+L2) | `npm run test:changed` (check `-- --list` first). Still run required tests outside the import graph. |
| Anything user-visible in the app | + L2 | The E2E suites the TESTING.md row names for that flow; edit or add the suite in the same PR. |
| Any code or tooling diff | L0 | `npm run typecheck` and `npm run build`, once, on the final diff. |
| Performance claims | Measurement | `../../resources/skills/vverify/benchmark.md`; opt-in benchmarks in TESTING.md (e.g. knowledge benchmark). |

## High-risk areas (blast-radius pass in review; required test shapes)

Session lifecycle, permission gating, IPC handlers, persistence, harness adapters — each has a
required test shape in TESTING.md ["Coverage rules for high-risk paths"](../../docs/TESTING.md#coverage-rules-for-high-risk-paths).
Permission-gating changes must keep `tests/review-fixes.test.ts` passing.

## L2 — how to run

- Build once, then pass only the edited/added suites to the guard — two commands (Windows
  PowerShell 5.1 has no `&&`): `npm run build`, then
  `node scripts/e2e-guard.mjs tests/e2e.<name>.test.ts [...]`. The guard refuses a stale `out/`.
  E2E launches the built `out/` directory, so a revert-and-rerun proof needs a build on both sides.
- Screenshots land in `tests/artifacts/` (gitignored); attach the relevant ones to the PR.
- Manual acceptance (only when a suite isn't sensible): launch the built app with
  `--remote-debugging-port` and drive it with Playwright `connectOverCDP`; label it manual.
- Native folder dialogs (Ctrl+N, Ctrl+Alt+N) hang an E2E; use Ctrl+Shift+N or the per-folder +.
- Isolation: every suite launches its own app with `VOCS_CODE_USER_DATA` and temp harness homes
  (`isolatedEnv`). Never drive the owner's running dev or installed app, and never run
  `npm install`/`npm ci` while one is running (it locks `node_modules` binaries).
- Independent verifiers in a sandbox (e.g. Codex `workspace-write`) can't launch Electron, so they
  can't re-run L2; the builder's logged run outside the sandbox is recorded as `builder-only` (see
  vverify §5). If nobody ran it, L2 is INCONCLUSIVE.

## Live and opt-in checks

Required where TESTING.md calls for them (provider-credit suites, real Pi, packaged app, deployed
relay). If the runtime, credentials or platform are unavailable, the layer is INCONCLUSIVE — say so.

## L3 candidates (not yet required)

No formal checks exist yet. Candidates for `vformal`, in priority order:
1. Session lifecycle state machine (running / stopped / error / restart).
2. Permission gating — a denied operation never executes.
3. Mission mode Builder lifecycle and approval routing.

When one is built, add its `formal/<area>.md` and mark the area L3 here.
