# Testing & Verification Reference

This is the source of truth for the repo's verification tiers, commands, and coverage. The
always-on rules are in [`AGENTS.md`](../AGENTS.md); the [feature map](../.vocs/playbooks/feature-map.md)
tells playbooks which verification layers apply.

## Commands

```bash
npm run dev                    # electron-vite dev server with HMR
npm run typecheck              # desktop, web, relay, and tests, all strict, then the noUncheckedIndexedAccess ratchet
npm run lint                   # escape-hatch budget and import graph, then type-aware Oxlint
npm run lint:static            # just the escape-hatch budget and import graph
npm run lint:suggest           # diff-scoped advisor: local ratchet debt and determinism hints on touched files
npm run test:changed           # broad affected-test run for shared or uncertain changes
npm run test:changed -- --list # see which test files would be selected, without running them
npm --silent run test:changed -- --plan # emit only the local selection plan as JSON
npm run test:pr                # reproduce the hosted develop test gate: allowlist + affected files (not another local requirement)
npm test                       # full offline suite — release gate
npm run build                  # desktop out/ and web relay/public/app/
npm run dist:win               # NSIS installer + dist/win-unpacked/
```

`noUncheckedIndexedAccess` is not switched on yet, so `npm run typecheck` ends with a ratchet
(`scripts/strict-index-ratchet.mjs`, about 7 s).
- It runs `tsc --noUncheckedIndexedAccess` for the node, web and relay projects and compares the
  errors with `scripts/strict-index-baseline.json`.
- An error's fingerprint is its file, its TS code and the trimmed text of its line, so moving code
  doesn't churn the baseline.
- Only a new error fails. Editing a line that already has one counts as new, so guard that access
  while you are there; a real check, not `!`.
- `--update` drops fixed errors from the baseline. `--accept` records a deliberate exception: say why
  in the PR.

An unpackaged run (`npm run dev`, `npm run preview`) keeps its settings, sessions, logs and
keychain entries in a `Vocs Code (Dev)` userData directory, under a `dev.vocs.vocscode.dev`
AppUserModelID and `Vocs Code (Dev)` Start Menu shortcut, so it never shares the installed app's
single-instance lock, shortcut or profile — the two run side by side. The e2e suites go further and
isolate every launch with their own `VOCS_CODE_USER_DATA` temp directory.

## Verification tiers

`develop` is the integration branch and is kept fast to iterate on; `master` is the release gate
and carries the full weight.

Before pushing a code or tooling patch to a PR branch (including a draft or CI fix), run the
same full `npm run lint` used in CI and fix lint failures first. `lint:suggest` and post-edit
feedback are advisory, not substitutes. Pure prose changes don't need local lint.

Verify the final patch before marking the PR ready for review, except for checks covered by a
valid owner waiver. A local commit can come first. `vverify` commits first so the evidence can identify the exact patch. Rerun affected
checks if the final patch changes; reuse the full lint result if its inputs haven't changed.
If proof is missing, name the gap and follow the [merge hold rules](RELEASING.md#merging-integration-prs).
An [owner waiver for manual live checks](RELEASING.md#owner-waiver-for-manual-live-checks) leaves the
verdict `INCONCLUSIVE`; link the owner's comment in **Verification**.

| Tier | When | Local, before the PR is ready for review | CI |
| --- | --- | --- | --- |
| Develop | every PR into `develop` | affected regression tests; lint before push, final typecheck and build for code/tooling; guarded E2E for changed flows | typecheck, lint, `test:pr` (allowlist + the diff's affected offline tests), `test:relay-do`, build (Ubuntu) |
| Release | PRs into `master`, pushes to `master`, manual dispatch; also every push to `develop`, where nothing waits on it | nothing extra — CI runs it | full `npm test`, all no-provider E2E (`test:e2e:ci`), Windows ownership/recovery and packaged-app smoke |
| Live | by hand, as the sections below require | provider-credit and logged-in-runtime suites | never |

### Before marking a develop PR ready for review

1. **Contained change:** Run the new/edited offline tests and the named tests for the affected area
   together (`npx vitest run tests/<file>.test.ts [other exact files]`). Don't run the import graph
   or repeat the CI allowlist for the same coverage: the hosted `test:pr` adds the PR's affected
   offline tests to the allowlist, so a test you missed still runs before merge. Keep the [high-risk test shapes](#coverage-rules-for-high-risk-paths).
   For prose-only edits, review the diff and run any tests that read those docs instead of rebuilding.
   Markdown shipped as an app resource or used as a fixture isn't prose-only.
2. **Shared contract, uncertain scope, or toolchain change:** Run `npm run test:changed`. Use
   `npm run test:changed -- --list` to see the selection before committing to a long run. Still run
   required tests not in the list: Vitest's import graph can't see every subprocess input, disk
   fixture, or opt-in suite. Appending test filenames to `test:changed` *filters* its selection; it
   doesn't add extra files. An empty selection or a skipped test is not verification of a change.
3. **Final code/tooling diff:** Run `npm run lint` before push, and run `npm run typecheck` and `npm run build`. Reuse that build
   and pass just the new/edited no-provider E2E files to `node scripts/e2e-guard.mjs`. Run manual/opt-in
   checks when the coverage map calls for them. Don't run the full release tier for a routine PR.

`test:changed` compares your branch to its merge base with `origin/develop`, plus staged, unstaged
and untracked edits. Fetch to refresh the base; set `VOCS_CODE_TEST_BASE` to use another ref. A
`package.json`, lockfile, `tsconfig*.json`, or Vite/Vitest/Electron-Vite config change **on your
branch or worktree** falls back to the full offline suite: it can affect tests that don't import it.
An upstream-only edit no longer triggers that fallback.

Changes to `src/renderer/src/**/*.css` also select `tests/store-reset-and-layers.test.ts` in the
unfiltered plan, list and run. The suite reads CSS from disk, so Vitest's import graph alone won't
select it. This addition matches the exact discovered test path, preserves the project's
exclusions, and excludes the remote-live file before expanding the import graph. Discovery fails
if the canonical suite is missing or excluded; a run also fails if it has no ordinary passing tests
(expected failures don't count). Extra arguments other than bare `--list` keep the usual Vitest CLI
selection and don't add the suite outside the import graph (unless the full-suite fallback applies).

`offline.renderer-css-layers` runs `node scripts/test-changed-selected.mjs --css-layers` to verify
only the canonical suite, regardless of the diff. This check requires at least one ordinary passing
case, requires assertions in every executed case, and rejects executed expected-failure cases
(`it.fails`), which can mask assertion errors. A similarly named suite can't satisfy it.

Use `npm run test:changed -- --plan` to inspect the unfiltered local selection without executing
suites. Use `npm --silent run test:changed -- --plan` for machine consumers: `--silent` suppresses
npm's script banner. `--plan` must be the only argument after the npm separator; it does not accept
`--list`, filename filters, or Vitest options. `VOCS_CODE_TEST_BASE` still applies.

The JSON object contains `criterion` (`offline.changed-tests`), `base` (the resolved base commit
passed to selection, not necessarily the merge base), `mode` (`affected` or `full-toolchain`),
`reason` (`changed-files` or the first lexicographically sorted toolchain path that triggered
fallback), `suites` (sorted, unique repo-relative paths with `/` separators), and `platform`,
`nodeVersion`, and `vitestVersion`. Selection comes from the same Vitest file listing as `--list`,
including the remote-live exclusion. It describes discovery, not which tests will run or skip.
An empty plan has `suites: []` and exits `1`; a missing base or failed discovery exits nonzero with
a diagnostic and no plan JSON. A nonempty plan exits `0`, which is not a test result.

This is a local runner aid, not a replacement for the feature map, hosted `test:pr`, or release
verification. See [portable verification records](VERIFICATION-RECORDS.md#local-changed-test-evidence)
for how to record an actual run.

`tests/workspace-files.test.ts` exercises real directory junctions on Windows and directory
symlinks on POSIX for exact resolution, escapes, fallback non-traversal and dangling links. POSIX
also exercises native file symlinks; the Windows junction checks do not claim file-symlink UX
coverage or require file-symlink privileges. Non-ENOENT propagation injects `lstat` errors because
a blocked descendant can report ENOENT on Windows rather than ENOTDIR.

Failures the release gate finds are fixed on `develop` with a normal PR before the ship PR merges.
For behavior changes, show the regression test failing before the change and passing after it.
Assert user-visible outcomes and production boundaries, not just helper results or internals. An
assertion that runs only inside `.catch()` is invalid: unexpected success could skip it. Where
duplication, retries, or partial writes are risks, check exact terminal states and counts.
Permission-gating changes must keep `tests/review-fixes.test.ts` passing and extend execution-level
coverage. Screenshots land in `tests/artifacts/` (gitignored).

The relay is covered at four depths. `tests/fake-relay.ts` serves the relay's **real** route table
and frame router (`relay/src/routes.ts`, `relay/src/hub.ts`) over `ws` sockets that throw on send
after close like a Durable Object's, so the remote suites exercise production rules, not a
re-implementation. `npm run test:relay-do` runs the Hub in workerd (tags, hibernation, queues,
edge rate-limit bindings). `tests/remote-workerd.test.ts` — part of `npm test`, about four
seconds — starts the whole relay Worker locally in workerd (`tests/support/local-relay.ts`, wrangler's
programmatic dev server with a throwaway secret) and runs the full smoke flow against it over real
sockets: pairing, the sealed credential, proof-of-possession tokens, handshake, invoke, mirror key,
revocation. It is what found a refused request's unread body ending a `wrangler dev` session and a
revocation answering 500, which no fake could. `e2e.web-dashboard` (in `test:e2e:ci`) loads the
web dashboard in Electron's Chromium from that local relay: two desktops join through its Connect
with Vocs page (one through the retired `/app` link), upload their analytics, and the page shows
them combined and apart under the static CSP;
and, through `tests/support/test-landing.ts` (a stand-in for the landing that signs per-account
assertions, gates owner routes and isolates accounts), Connect with Vocs, account switching and
pairing from the signed-in computer list. `e2e.remote` drives the desktop side of the same flow in
the real app. The opt-in **deployed** smoke runs the flow against the incumbent production account;
it needs the enrollment secret and a signed-in session cookie kept outside the repo:

```bash
REMOTE_LIVE=1 REMOTE_LIVE_ORIGIN=https://code.vocs.io \
  REMOTE_LIVE_TOKEN_FILE=/absolute/path/to/relay-enroll-token.txt \
  REMOTE_LIVE_SESSION_COOKIE_FILE=/absolute/path/to/incumbent-session-cookie.txt npm run test:remote-live
```

It attempts to revoke temporary devices and clear its mirror, including recovery through the
claimant-only poll capability if the approved browser response is lost. A failed run can still
leave devices when neither side receives credentials; inspect/revoke them through an existing
authenticated desktop before rerunning. Never run it against a shared account without
authorization. The session-cookie preflight verifies it belongs to `vocs-v1` before any mutation;
keep that HttpOnly credential private. With `REMOTE_LIVE=1`, missing origin, token file or session
cookie fails loudly before network access. `npm test` excludes it, so a green offline run is not live
verification. Run it
after any production relay/landing deploy and after pairing, socket or mirror changes; if no
credentials or deployment are available, report the live tier as unverified.

## Playbook verification tools

- [Check plan](../scripts/check-plan.mjs): choose required checks from trusted base policy before
  running tests. A plan is not evidence.
- [Readiness](../scripts/pr-readiness.mjs): report-only pilot for proof freshness and PR head
  checks, with a separate head-matched merge helper. Follow [Releasing](RELEASING.md#merging-integration-prs).
- [Regression replay](../scripts/regression-replay.mjs): prove a named assertion fails for the
  expected reason at a pinned baseline and passes at a pinned candidate. See
  [portable verification records](VERIFICATION-RECORDS.md#replay-and-readiness) for the handoff.
- [Skill-pack version](../scripts/skill-pack-version.mjs): the develop PR gate requires a version
  bump when the pack hash changes against the merge base and rejects any version decrease.
- [Builder lifecycle scope](../scripts/builder-lifecycle-scope.mjs): selects when the develop PR
  job **Windows Builder lifecycle (offline)** runs and which suites it runs.

After a hard kill, remove only the stranded replay worktrees under `vocs-regression-*` with
`git worktree remove` from the source repo (use `--force` for a dirty replay checkout), then
`git worktree prune` if a checkout is already gone. Git worktree removal does not traverse the
ancestor `node_modules` link. Before deleting the temp folder recursively, unlink that junction
first (plain `rmdir` without `/s` in `cmd.exe`): PowerShell 5.1 `Remove-Item -Recurse` follows
junctions and could delete the linked dependencies.

### Offline integrated acceptance

Run `npx vitest run tests/playbook-acceptance.test.ts` for playbook or Builder lifecycle changes.
It uses a scripted Builder, a throwaway repo and bare remote, and a fake `gh` to exercise dispatch,
wake, proof handoff, readiness, merge readback, and cleanup. It does not cover model behavior, real
harness wake behavior, provider authentication, or GitHub's live API and branch protection.
Live acceptance with a real harness is a separate opt-in gate.

## Opt-in Electron suites (no provider key)

Use the matching `tests/e2e.<name>.test.ts` files from the coverage map. Build once for the same
checkout and pass all changed no-provider suites in one guarded invocation. For example:

```bash
npm run build && node scripts/e2e-guard.mjs tests/e2e.themes.test.ts tests/e2e.ui-modes.test.ts
# Standalone web-only check builds its own web output (no desktop bundle needed):
node scripts/e2e-guard.mjs tests/e2e.web-dashboard.test.ts
# If npm run build just passed in the same checkout and sources haven't changed, reuse its web output:
VOCS_CODE_E2E_WEB_PREBUILT=1 node scripts/e2e-guard.mjs tests/e2e.web-dashboard.test.ts
# Reproduce the full release E2E job when diagnosing release CI:
npm run build && VOCS_CODE_E2E_WEB_PREBUILT=1 npm run test:e2e:ci
```

The guard sets the UI and terminal gates and rejects skipped or uncollected tests. It also refuses
to start when `out/` is missing or older than any source file under `src/` or `resources/` (Git-ignored
files aside): run `npm run build` first. A packaged run (`HARNESS_E2E_EXE`) and a web-dashboard-only
run skip that check; `VOCS_CODE_E2E_ALLOW_STALE_BUILD=1` overrides it. Run the
remaining opt-in suites only when required:

```bash
# Vox Bot uses a real installed Pi runtime and an offline scripted model. Reuse the desktop build.
VOCS_CODE_PI_INTEGRATION=1 node scripts/e2e-guard.mjs tests/e2e.vesta.test.ts
VOCS_CODE_E2E_UI=1 VOCS_CODE_PI_INTEGRATION=1 npx vitest run tests/pi-subagents.integration.test.ts tests/e2e.pi-tools.test.ts
# Pi main chat: same Pi 1.8.0 npm installation in SDK and CLI modes, fresh profiles, no live auth.
VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent node scripts/e2e-guard.mjs tests/e2e.pi-sdk.test.ts
# Run the standalone child tests (including Fast mode and background subagents), no Electron:
VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent npx vitest run tests/pi-sdk-runtime.test.ts tests/pi-sdk-worker.test.ts tests/pi-background-parity.integration.test.ts
# Repeat with HARNESS_E2E_EXE pointing to the packaged app to check bundled Pi resources.
# Windows auto-update: disposable unpacked app and a loopback feed (startup, manual check, handoff on quit).
npm run dist:dir -- --publish never && HARNESS_E2E_EXE="dist/win-unpacked/Vocs Code.exe" node scripts/e2e-guard.mjs tests/e2e.update.test.ts
```

`e2e.pi-sdk` verifies the actual CLI entry or SDK worker. Both lanes cover write/edit aliases,
questions, foreground Explore, Steer without a late write, direct streaming Interrupt, a global Pi
command submitted from the composer, and denied/approved stdio MCP calls. The same suite covers
runtime selection, concurrent chats, restart, and an invalid SDK path that leaves CLI working.
The standalone tests check Fast request fields on the wire against loopback, SDK trust and approvals
on extension reload, direct and nested native MCP resource approvals against a local stdio server,
and a background child that completes and wakes its parent once. These do
not verify service from a live Fast provider or live OAuth. On Windows, use an npm prefix install
with its `node_modules/.bin/pi.cmd` next to the installed package tree. The CLI wrapper/argument
audit stays in `e2e.pi-tools`, pinned to Pi 0.85.1.
On macOS, unset `ELECTRON_RENDERER_URL` and set `VOCS_CODE_E2E_VISIBLE=1` for these runs.

`npm run test:e2e:ci` runs no-provider suites (including `e2e.notification-sounds`, `e2e.layout`, `e2e.split`, `e2e.processes`, `e2e.dictation`, `e2e.ui-modes`, `e2e.typography` and the
seeded `e2e.subagents` panel tier) and fails if any of them reports *skipped*. The real-Pi test inside
`e2e.subagents` is registered only with `VOCS_CODE_PI_INTEGRATION=1` and remains opt-in. The
`tests/test-inventory.test.ts` gate requires every `e2e.*.test.ts` file to be in that CI list or
explicitly classified as requiring a provider, installed Pi, or packaged app.

Any run with `VOCS_CODE_E2E_UI=1` or `HARNESS_E2E=1` parks its window outside every display and never
takes focus, so suites can run while you work. `VOCS_CODE_E2E_VISIBLE=1` brings the window back on
screen when you need to watch a run.

## Which suite a change must keep passing

Run the named offline tests for the area you changed. The E2E entries tell you which suite to
extend when the change affects a flow it drives; run the files you edited or added before merging.
The full no-provider inventory runs at release. Live and other opt-in checks still apply where
called out (see [Keeping the suites alive](#keeping-the-suites-alive)).

| You changed | Offline checks, E2E to maintain, and applicable opt-ins |
| --- | --- |
| Transcript link destinations and file mentions, the source editor drawer (`FilePreviewPane.tsx`, `FileSourceEditor.tsx`), Files tab, workspace file resolution and saves | `tests/transcript-link-kinds.test.tsx`, `tests/file-refs.test.ts`, `tests/file-links.test.tsx`, `tests/file-editor-language.test.ts`, `tests/markdown-cache.test.ts`, `tests/workspace-files.test.ts`, `tests/handler-registry.test.ts`, `tests/harness-setup-ipc.test.ts` + `e2e.files` (computed link, syntax, and gutter colors, line jumps, real saves) |
| Sidebar, New Session dialog, session lifecycle | `e2e.terminal` (no key) + `e2e.electron` (live) |
| `/housekeep` review, recent-session protection and checked worktree removal | `tests/housekeep*.test.ts(x)`, `tests/handler-registry.test.ts`, `tests/harness-setup-ipc.test.ts` + `e2e.session-view` (real temporary Git worktrees and saved settings, no provider) |
| Keep computer awake (`keep-awake.ts`, desktop owner IPC, composer switch) | `tests/keep-awake.test.ts`, `tests/keep-awake-ui.test.tsx`, `tests/harness-setup-ipc.test.ts`, `tests/handler-registry.test.ts` + `e2e.session-view` (Windows-capable, loopback streaming, real quit/relaunch; both power API methods stubbed before app startup) |
| Automatic session titles (`session-title.ts`, `SessionManager.scheduleLlmTitle`) | `tests/session-title-rename.test.ts` + `e2e.session-view` (loopback utility model, turn completion and sidebar/header updates) |
| Activity tray and "done · not viewed" — the header trigger, `ActivityTray.tsx`, `activity.ts`, the viewing dwell (`useSessionViewing`), `DesktopFocusTracker`'s visible set, `SessionManager.markViewed` / turn-end marking | `tests/activity-tray.test.tsx`, `tests/session-viewing.test.tsx`, `tests/session-unseen.test.ts`, `tests/desktop-focus.test.ts` + `e2e.session-view` (review screenshot `tests/artifacts/session-view-06-activity-tray.png`) |
| Git tab (Branches, Worktrees, PRs and Issues), including `git-panel-cache.ts` | `tests/git-panel-refresh.test.tsx`, `tests/git-panel-pr-dialog.test.tsx`, `tests/git-error-banner.test.tsx`, `tests/git-setup-ui.test.tsx` + `e2e.git` (session switching in Standard and Zen, refresh and GitHub previews) |
| Sidebar PR labels (`SessionManager`, `branchGitState`) | `tests/session-pr-refresh.test.ts`, `tests/git-branch-state.test.ts`, `tests/startup-perf.test.ts` + `e2e.git` (latest mentioned PR merges, with fake `gh` and the Git panel closed) |
| GitHub PR links in transcripts (`Transcript.tsx`, `git:pullRequest`) | `tests/pr.test.ts`, `tests/git-panel-pr-dialog.test.tsx`, `tests/handler-registry.test.ts` + `e2e.git` (opening the linked PR in Standard and Zen) |
| Right-click menus (`components/ContextMenu.tsx`), folder removal | `tests/context-menus.test.tsx`, `tests/folder-remove.test.ts` + `e2e.context-menu` |
| Transcript image lightbox zoom/pan, and copy image from the Files drawer or lightbox | `tests/image-lightbox.test.tsx`, `tests/file-links.test.tsx` + `e2e.files` (real wheel and drag gestures; native image encoding with the clipboard write intercepted) |
| Composer, attachments, model/capability UI | `e2e.vision`, `e2e.models` |
| Composer slash commands answered in the transcript (`/doctor`) | `tests/composer-doctor.test.tsx` + `e2e.doctor` |
| Shared Skills catalog, owner IPC, and `/skill` | `tests/shared-skills.test.ts`, `tests/shared-skill-turn.test.ts`, `tests/handler-registry.test.ts`, `tests/harness-setup-ipc.test.ts`, `tests/composer-harness-commands.test.tsx` + `e2e.shared-skills` and `e2e.session-view` (built-in skill navigation). The new E2E launches real Electron and a scripted ACP agent, verifies exactly one prompt, then relaunches with the same profile. Run the separate [live Shared Skills smoke](SHARED-SKILLS.md#verification) to certify logged-in runtimes. |
| Portable verification record evaluation (`scripts/verify-evidence.mjs`) | `tests/verify-evidence.test.ts`; run the standalone example in [Verification records](VERIFICATION-RECORDS.md) |
| Harness-native slash commands (adapter reporting, `/` popover, `//name` route) | `tests/harness-commands.test.ts`, `tests/composer-harness-commands.test.tsx`, `tests/claude-goal-commands.test.ts`, `tests/pi-startup-compatibility.test.ts`, `tests/acp-turn-state.test.ts`, `tests/codex-skills.test.ts` + `e2e.harness-commands` |
| Playbook check planning, readiness, replay and pack version gate | `tests/check-plan.test.ts`, `tests/pr-readiness.test.ts`, `tests/regression-replay.test.ts`, `tests/skill-pack-version.test.ts` |
| Playbook or Builder lifecycle changes | `tests/builder-lifecycle-scope.test.ts`, `tests/playbook-acceptance.test.ts`; see [offline integrated acceptance](#offline-integrated-acceptance) and the focused Windows Builder job |
| Bundled v* playbook skills — content (`resources/skills/v*`), the repo overlay (`.vocs/playbooks/`), sync into harness skill folders (`main/skill-pack*.ts`, `skillPack:*` IPC), the Skills page switch and first-run notice (`SkillPackControls.tsx`) | `tests/v-playbooks.test.ts` (also pins `docs/playbook-flows.html` and its History row to `SKILL_PACK_VERSION`), `tests/varchitect-report.test.ts` (the varchitect report template renders its example data and reports bad data), `tests/skill-pack-ui.test.tsx`, `tests/skill-pack.test.ts` (checks `SKILL_PACK_HASH` against the bundle; the PR gate enforces `SKILL_PACK_VERSION`), `tests/skill-pack-upgrade.test.ts` (offline Claude install, upgrade, and discovery), `tests/skills.test.ts`, `tests/handler-registry.test.ts` + `e2e.session-view` (isolated harness homes with `VOCS_CODE_SKILL_SYNC=1`: install, name clash left alone, notice once, switch off/on across a restart) |
| Usage panel, `/usage` shortcut, and desktop subscription limits | `tests/session-usage.test.ts`, `tests/usage-panel.test.tsx`, `tests/composer-harness-commands.test.tsx`, `tests/codex-quota.test.ts`, `tests/claude-usage-accounting.test.ts`, `tests/harness-setup-ipc.test.ts`, `tests/handler-registry.test.ts` + `e2e.usage` (automatic inline Codex limits, passive Claude observations, and manual vendor launches; no harness prompt) |
| Analytics dashboard, `src/main/analytics*.ts`, `src/shared/analytics/**` | `tests/analytics*.test.ts(x)` + `e2e.vision`, `e2e.usage` (PR analytics, seeded and offline) |
| Settings navigation/search, `settings-catalog.ts`, `SettingsPrimitives.tsx`, `components/settings.css` | `tests/settings-navigation.test.tsx`, `tests/branch-prefix-settings-ui.test.tsx`, `tests/context-ui.test.tsx` + `e2e.layout`; update and run the affected section’s E2E below. The layout suite captures isolated light/dark review screenshots in `tests/artifacts/settings-redesign-*.png`; see [Settings UX](SETTINGS.md). |
| Session search (`SearchModal.tsx`, `src/main/search.ts`) | `tests/search.test.ts`, `tests/search-modal.test.tsx`, `tests/handler-registry.test.ts` + `e2e.files` (switch categories with the same query and jump to a historical transcript match) |
| Desktop Sound settings, notification tones and in-app banners | `tests/notification-sounds.test.ts`, `tests/notification-banners.test.ts`, banner cases in `tests/a11y.test.tsx`, `tests/session-unseen.test.ts`, `tests/ongoing-activity.test.ts`, `tests/settings-navigation.test.tsx` + `e2e.notification-sounds` (Preview alignment, live cue playback, Off and restart persistence, bottom-right banners in Standard and Zen), `e2e.layout` (compact geometry, light/dark Sound screenshots). |
| Themes, `styles.css`, terminal colours | `e2e.themes`, `e2e.ui-modes` (Zen restyles the standard tree, so a `styles.css` change can move it) |
| Text & fonts — `shared/typography.ts`, `TypographySettings.tsx`, `applyTypography` (`theme.ts`), the interface-size zoom in `src/main/index.ts`, the `--content-*` / `--code-size` / `data-width` rules | `tests/typography.test.ts` + `e2e.typography` |
| Interface modes — `shared/ui-modes.ts`, `ui-zen.css`, `ui-mode.ts`, `applyUiMode` (`theme.ts`), Appearance → Interface, Zen's one-button title-bar menu, the CSS hooks on session rows and work chips (`data-status`, `data-tone`, `data-pinned`, `data-short`) | `tests/ui-modes.test.tsx`, `tests/ui-modes-settings.test.ts`, `tests/zen-panel-rail.test.tsx` (Zen's side-panel rail, peek and pins) + `e2e.ui-modes` (review screenshots `tests/artifacts/ui-modes-*.png`). A change to a component either mode restyles (sidebar, header, transcript, composer, side panel, settings) needs a look in Zen too |
| Terminal panel, PTY, `terminal/host.ts` | `e2e.terminal` |
| Which permission tiers a harness may run (`closestPermissionMode`, create/switch/fork/remote create) | `tests/permission-tiers.test.ts`, `tests/control-service.test.ts`, `tests/cursor-harness.test.ts` |
| Approval cards and structured questions, `harness/permissions.ts` | `tests/approval-card.test.tsx`, `tests/pi-questions.test.ts`, `tests/claude-questions.test.ts`, `tests/codex-approvals.test.ts`, `tests/acp-elicitation.test.ts` + `e2e.transcript` (seeded question layout/state only), `e2e.antigravity-turn` (scripted ACP form elicitation and restart), `e2e.pi-tools` (real question answer/context → Pi, Skip, and restart), `e2e.approval` (live). Pi question transport also requires `VOCS_CODE_PI_INTEGRATION=1 vitest run tests/pi-questions.integration.test.ts` (scripted provider, cancellation/stale reply recovery). |
| First-time onboarding and setup recovery (`harness-setup.ts`, `setup-steps.ts`, `OnboardingWizard`, `HarnessSetup`, `OnboardingProvider`, `components/setup/*`, Settings → Harnesses, Home/Settings/New Session entry points) and the app-installed Pi SDK (`pi/sdk-runtime.ts` selection and `piSdkStatus`, `runtime.ts` `install('pi-sdk')`) | `tests/setup-steps.test.ts`, `tests/harnesses-settings.test.tsx`, `tests/new-session-dialog.test.tsx`, `tests/pi-sdk-runtime.test.ts`, `tests/harness-readiness.test.ts`, `tests/runtime.test.ts`, `tests/harness-setup.test.ts`, `tests/harness-setup-ipc.test.ts`, `tests/onboarding-ui.test.tsx`, `tests/handler-registry.test.ts`, `tests/review-fixes.test.ts` + `e2e.harness-setup`, `e2e.models`, `e2e.vision`, `e2e.instructions`, `e2e.session-view`. Retain draft/save failure recovery, unknown sign-in, catalog fallback, stale-response, owner-main-frame dispatch and restart coverage. Use isolated, existing vendor homes and APPDATA directories; no live OAuth or paid prompts in these suites. See [Onboarding](ONBOARDING.md). |
| Google Antigravity CLI, interactive usage launcher and ACP session dispatch | `tests/acp-turn-state.test.ts`, `tests/session-resume.test.ts`, `tests/harness-readiness.test.ts`, `tests/harness-setup.test.ts`, `tests/harness-setup-ipc.test.ts` + `e2e.models`, `e2e.antigravity-turn` + live `HARNESS_SMOKE_ONLY=antigravity HARNESS_SMOKE_RESUME=1`. Verify every permission mode at dispatch (Plan denials, one-time grants only), stalled-prompt recovery, and a resumed signed-in Gemini session. The quota launcher is tested offline; it does not send `/usage` to the CLI for the user. |
| Harness CLI update check (`runtime.ts` `checkUpdates`, Harness logins card) | `tests/harness-updates.test.ts`, `tests/harness-update-ui.test.tsx` + `e2e.vision` |
| Vox Bot panel, `agents/` pi bridge, `resources/pi/vocs-code-vesta.ts` | `tests/vesta.test.ts` + `e2e.vesta` (opt-in, real pi) |
| Updater, `main/updater*.ts`, sidebar update button, About updates panel | `tests/updater.test.ts`, `tests/update-ui.test.tsx` + `e2e.update` (opt-in, packaged + mock feed) |
| pi harness (`harness/pi.ts`), `resources/pi/**` | `tests/pi-steering.test.ts`, `tests/pi-steering-session.test.ts`, `tests/pi-mcp-cancellation.test.ts` + `VOCS_CODE_PI_INTEGRATION=1 vitest run tests/pi-steering.integration.test.ts tests/pi-tool-compatibility.integration.test.ts tests/pi-subagents.integration.test.ts tests/pi-subagent-control.integration.test.ts tests/pi-questions.integration.test.ts tests/e2e.pi-tools.test.ts` + live `HARNESS_SMOKE_ONLY=pi`. Steering coverage retains shell/foreground-child cancellation with no late write, successful exactly-once redirection, queued images/FIFO order, rapid steers, natural completion, late dialogs, disposal, and delayed stats. Desktop subagent Stop/Steer must reach the child through its acknowledged control, never as a parent message or interrupt (`tests/subagent-control.test.ts`). |
| Pi global settings (`main/pi-config.ts`, Settings → Pi) | `tests/pi-config.test.ts`, `tests/pi-settings.test.tsx`, `tests/handler-registry.test.ts` + `e2e.pi-settings`; retain concurrent-write/reload, write-failure recovery, prompt-byte-budget, pending-draft and stale-response regressions. |
| Subagents panel, right-panel split | `e2e.subagents`, `e2e.layout`, `e2e.files` |
| Project knowledge and intelligence (`src/main/knowledge/**`, `src/main/intelligence/**`, `resources/mcp/vocs-memory.mjs`, Knowledge panel) | `tests/knowledge*.test.ts`, `tests/search.test.ts`, `tests/passive-learning.test.ts`, `tests/intelligence-*.test.ts`, `tests/intelligence-ui.test.tsx`, `tests/mcp-memory.test.ts`, `tests/handler-registry.test.ts` + `e2e.knowledge`; keep the real stdio-to-loopback boundary, collection isolation, revoked/forgotten records and quit/relaunch. Use ordinary loopback turns to verify topical agent recall as cited history, review-only draft persistence and approval, and no background model requests. Preserve opt-out and prove drafts never enter the digest before review. Knowledge Usage keeps opt-in, exact separate Evidence/MCP counts, owner-only feedback, content-free persistence and reset through restart. |
| The app's instruction layer (`src/main/app-instructions.ts`, Settings → Instructions, `harness/system-prompt.ts`, `session-manager.ts` first-message priming) | `tests/app-instructions.test.ts`, `tests/instructions-ui.test.tsx`, `tests/claude-project-instructions.test.ts`, `tests/pi-startup-compatibility.test.ts`, `tests/fork-context.test.ts`, `tests/handler-registry.test.ts` + `e2e.instructions` |
| Chat history import (`main/chat-import.ts`, `SessionStore.importSession`, `SessionManager.importChats`, Settings/onboarding → Import chats) | `tests/chat-import*.test.ts(x)`, `tests/handler-registry.test.ts` + `e2e.instructions` (isolated Claude/Codex fixtures, accepted parent chains, unsupported lineage refusal, import/remove races, registration failure → reopen/rescan → explicit repair → restart, stale-repair refusal and native-session deduplication, skip-reason breakdown/reset, source preservation, live folder retention and restart deduplication) |
| Vocs account broker/settings and kept sign-in (`main/vocs-account.ts`, `shared/vocs-account.ts`, `VocsAccountSettings.tsx`, the `vocs-account:*` ids in `main/secrets.ts`) | `tests/vocs-account.test.ts`, `tests/vocs-account-persistent.test.ts`, `tests/vocs-account-settings.test.tsx`, `tests/handler-registry.test.ts`, `tests/harness-setup-ipc.test.ts`, the MCP OAuth suites, `tests/unit-secrets.test.ts` + `e2e.vocs-account`, `e2e.layout`; preserve owner-frame IPC, no-secret state, cancellation/retry/expiry/account-switch, vault-before-use rotation, offline-versus-ended refresh outcomes and no automatic tool authorization. The fake issuer in `vocs-account-persistent` follows the identity-service contract; no suite contacts a real issuer. Real PC steps: [ACCOUNT-STAGING-TEST.md](ACCOUNT-STAGING-TEST.md). |
| Vocs MCP Hub connections (`main/vocs-hub.ts`, the `keepRefreshToken` option in `mcp/oauth.ts`, the `vocs-hub:*` ids, `vocs-openrouter` injection, the Hub controls in `VocsAccountSettings.tsx`) | `tests/vocs-hub.test.ts` (fake Hub on a local HTTP server: real SDK OAuth, keychain record, the loopback proxy through the app's own MCP client, renewal/rotation order, 401 retry, `invalid_grant`, restore, revocation, account lifecycle, session injection), `tests/mcp-oauth.test.ts`, `tests/vocs-account.test.ts`, `tests/vocs-account-settings.test.tsx`, `tests/handler-registry.test.ts`, `tests/harness-setup-ipc.test.ts`, `tests/codex-mcp-config.test.ts`, `tests/pi-mcp-builtin-trust.test.ts` + `e2e.vocs-account` (keychain-sealed restore, Disconnect revocation through an in-main fetch interceptor, restart). Keep the Hub token out of every harness-visible value, the vault write before first use, and no request at launch; no suite contacts mcp.vocs.io. |
| MCP layer (`src/main/mcp/**`), built-in servers, computer use (`mcp/cua.ts`, `cua-preview.ts`, `CuaCard.tsx`, `DesktopTab.tsx`) | `tests/mcp.test.ts`, `tests/mcp-gitnexus.test.ts`, `tests/mcp-client.test.ts`, `tests/mcp-client-http.test.ts`, `tests/mcp-oauth.test.ts`, `tests/mcp-oauth-transport-race.test.ts`, `tests/cua.test.ts`, `tests/cua-preview.test.ts`, `tests/cua-card.test.tsx`, `tests/desktop-tab.test.tsx`, `tests/right-panel-bottom.test.tsx` |
| Remote access panel, `src/main/remote/**`, relay `/devices`, audit and view-only policy, the pairing QR (`shared/qr.ts`, `PairingQr.tsx`) | `e2e.remote` + `tests/remote-audit.test.ts`, `tests/remote-host-lifecycle.test.ts`, `tests/remote-e2e.test.ts`, `tests/web-client.test.ts`, `tests/remote-ui.test.tsx`, `tests/qr.test.ts` |
| Remote controller MCP (`shared/control.ts`, `main/control/**`, controlled SessionManager turns, `relay/src/control-*.ts`, `relay/src/entry.ts`, `ControlSettings.tsx`) | `tests/control-service.test.ts`, `tests/control-turns.test.ts`, `tests/control-relay.test.ts`, `tests/control-relay-workerd.test.ts`, `tests/handler-registry.test.ts`, `tests/remote-ui.test.tsx` + `e2e.remote`. `test:relay-do` exercises discovery over the named binding, with two authenticated simulated hosts, denial before dispatch and nonce replay across restart. Retain the affected lifecycle and relay rows below. The separate gateway repos own their OAuth/consent tests; actual Dots/Muse and two real computers are rollout gates, not implied by offline success. |
| Windows local CLI/stdio discovery (`scripts/vocs-code.mjs`, `main/control/local.ts`, `windows-pipe.*`, `LocalControlSettings.tsx`) | `tests/local-control.test.ts`, `tests/local-control-cli.test.ts`, `tests/harness-setup-ipc.test.ts`, `tests/handler-registry.test.ts` + on Windows `tests/local-control-windows.test.ts` (native ACL, restricted-token denial, peer identity, frame limits and owner death) and `e2e.remote` (owner grant, CLI and SDK stdio, exact profile and revocation). See [LOCAL-CONTROL.md](LOCAL-CONTROL.md#verification). |
| Remote terminal (P3.5): `src/main/remote/terminal-streams.ts`, `TerminalManager.watch/snapshot`, `shared/remote-terminal.ts` | `tests/remote-terminal-streams.test.ts`, `tests/remote-e2e.test.ts`, `tests/terminal.test.ts` |
| Relay routing, accounts, auth, tokens or rate limiting (`relay/src/{account,core,routes,edge,rate}.ts`) | `tests/relay-account.test.ts`, `tests/relay-core.test.ts`, `tests/relay-routes.test.ts`, `tests/relay-edge.test.ts` + `tests/remote-e2e.test.ts`, `tests/remote-workerd.test.ts`, `test:relay-do`, `e2e.remote` |
| Web dashboard (`src/web/**`, `vite.config.web.ts`, `relay/public/_headers`, `relay/src/legacy-app.ts`) and the shared analytics view it reuses (`components/analytics/{AnalyticsView,env}.tsx`) | `tests/web-dashboard.test.tsx`, `tests/web-router.test.ts`, `tests/web-account.test.ts`, `tests/web-bundle.test.ts`, `tests/relay-page-layout.test.ts` (reads `_headers` and the `/app` redirect), `tests/analytics-dashboard.test.tsx` + `e2e.web-dashboard` (real browser, same-origin fonts and CSP, Connect with Vocs, light/dark and desktop/phone layout). Review `tests/artifacts/web-dashboard-*.png` after web visual changes. |
| Analytics snapshot, its relay storage and the desktop uploader (`shared/analytics/{snapshot,snapshot-codec,snapshot-wire,combine,usage-summary}.ts`, `relay/src/analytics.ts`, `main/remote/analytics-sync.ts`) | `tests/analytics-snapshot.test.ts`, `tests/relay-analytics.test.ts`, `tests/analytics-sync.test.ts`, `tests/analytics.test.ts`, `tests/relay-edge.test.ts` + `e2e.web-dashboard` |
| Relay browser client used by the pairing suites (`relay/src/web-client.ts`) | `tests/web-client.test.ts`, `tests/browser-socket.test.ts`, `tests/remote-workerd.test.ts`, `e2e.remote` |
| Relay Durable Object and frame routing (`relay/src/{worker,hub}.ts`, socket lifecycle/tags/queues) | `test:relay-do`, `tests/remote-workerd.test.ts` + `test:remote-live` against the deployed origin after deploy |
| CI workflows and test runners (`.github/workflows/`, `scripts/test-*.mjs`, `scripts/e2e-guard*.mjs`, `scripts/pr-test-files.json`) | `tests/ci-workflow.test.ts` and the affected runner tests: `tests/test-changed.test.ts`, `tests/e2e-guard.test.ts`, `tests/test-metrics.test.ts`, `tests/test-inventory.test.ts`. `vitest.relay.config.ts` or relay test config changes also need `npm run test:relay-do`. |
| Static checks (lint scripts in `package.json`, `.oxlintrc.json`, `scripts/static-budget.{mjs,json}`, `scripts/check-imports.mjs`, `scripts/lint-suggest.mjs`) or a new layer, import or escape hatch in production code | `npm run lint`, `tests/lint-command.test.ts`, `tests/static-budget.test.ts`, `tests/import-graph.test.ts`, `tests/lint-suggest.test.ts` (see [Static checks](#static-checks)) |
| Split view — panes, the active pane, the divider, drag-to-split, layout restore (`panes.ts`, `components/SessionPanes.tsx`, the `layout`/`activeId` pair in `store.ts`) | `tests/session-panes.test.ts`, `tests/split-view.test.tsx` + `e2e.split`; `e2e.files` checks the editor drawer does not resize the split |
| Transcript rendering — message rows, work/command collapse groups, tool cards, shell panels (`components/Transcript.tsx`, `transcript-window.ts`) | `tests/tool-group.test.tsx`, `tests/transcript-window.test.ts`, `tests/transcript-virtual.test.tsx` + `e2e.transcript` |
| Mermaid diagrams in rendered Markdown (`mermaid-diagrams.ts`, the `installMarkdownHandlers` wiring in `markdown.ts`, `.codeblock-diagram` styles, a `mermaid` upgrade) | `tests/mermaid-diagrams.test.ts` (Mermaid is a stand-in there: jsdom has no text layout) + `e2e.transcript` (a real drawing: unclipped labels, palette colors, Code toggle, parse failure, theme switch, no CSP violation) |
| Session view chrome — the one-row header and its changes chip, the run controls under the composer (`SessionControls.tsx`), the title bar's search and Vox Bot launcher, the sidebar's views, the sidebar's top row (Projects / Recent switch, Archived filter, New session icon) and the list it shapes (`settings.sidebarView`), the welcome screen (`Header.tsx`, `Composer.tsx`, `TitleBar.tsx`, `Sidebar.tsx`, `Welcome.tsx`) | `tests/header-actions.test.tsx`, `tests/fast-mode-ui.test.tsx`, `tests/session-view-chrome.test.tsx`, `tests/sidebar-recent-view.test.tsx`, `tests/sidebar-nav.test.tsx`, `tests/sidebar-view-settings.test.ts` + `e2e.session-view` (review screenshots in `tests/artifacts/session-view-*.png`), `e2e.models` |
| Processes panel — process tracking, attribution and ending (`process-tracker.ts`, `process-snapshot.ts`, `process-context.ts`, `resources/processes/**`, `shared/processes.ts`, `ProcessesTab.tsx`) | `tests/process-tracker.test.ts`, `tests/process-snapshot.test.ts` (its real-reader cases are gated to their platform: Ubuntu CI runs the POSIX one, the Windows offline job the Windows one), `tests/process-context.test.ts`, `tests/session-process-owner.test.ts`, `tests/processes-shared.test.ts`, `tests/processes-tab.test.tsx` + `e2e.processes` |
| Composer dictation and Settings → Voice (`src/main/dictation/**`, `src/shared/dictation.ts`, `renderer/src/dictation.ts`, `DictationControl.tsx`, `VoiceSettings.tsx`) | `tests/dictation-cloud.test.ts`, `tests/dictation-local.test.ts`, `tests/dictation-service.test.ts`, `tests/dictation-capture.test.ts`, `tests/composer-dictation.test.tsx` + `e2e.dictation` (including real Chromium with a fake input selected in Sound); a change to downloads, the pinned whisper.cpp release or the server launch also runs `VOCS_CODE_WHISPER_INTEGRATION=1 npx vitest run tests/dictation-whisper.integration.test.ts` (real download and transcription; add `VOCS_CODE_WHISPER_COMPUTE=gpu` on a Windows NVIDIA machine for the CUDA build) |
| Other `src/renderer/**` changes | The regression test and the suite(s) driving the affected flow. Add a suite for a new user-visible flow with no coverage; don't run the full E2E inventory by default. |

`.github/workflows/ci.yml` keeps develop PRs to typecheck, `npm run test:pr`, the relay Durable
Object suite, and a production build. Typecheck, lint, the relay suite and the build run in one job
beside the offline tests, which split across three Ubuntu shards; no-provider E2E splits across four
Windows shards. `scripts/test-shard.mjs` deals the sorted file list round-robin
(`VOCS_CODE_TEST_SHARD=<index>/<total>` for `test:pr` and `test:e2e:ci`), so each file runs in
exactly one shard and each shard still runs its files serially. The no-skip checks cover the files a
shard owns. The `typecheck · test · build (ubuntu)` and `e2e, no provider credit (windows)` jobs
only aggregate: they keep the required check names and pass only when every part passed. Locally,
leave the variable unset to run everything. `test:pr` runs a reviewed fast Vitest allowlist
(`scripts/pr-test-files.json`) with two isolated Vitest workers. This includes the CSS layer suite
by its exact path, even if the diff doesn't reach it through imports. It then runs, serially, every other
offline test file the PR reaches through the import graph (`vitest --changed` against the merge base
with `origin/develop`; the gate checks out full history for it). Affected extras use exact paths,
so a case or substring match can't run a file on the wrong shard. E2E, `*.integration` and live
files are left out. Missing, uncollected, failed or skipped tests
fail the check, except a case its own file gates with `it.runIf`/`it.skipIf` (or `describe.*`) to
the other platform or to an opt-in variable (see [Platform-gated tests](#platform-gated-tests)). A
toolchain change (as for `test:changed`), more than 120 affected files outside the allowlist
(`VOCS_CODE_PR_AFFECTED_CAP`), or an unresolvable base runs the full offline suite instead, still
checking the allowlist the same way. The two-worker override does not apply to the affected, full
offline or Electron runs. Full offline Vitest, no-provider Electron E2E, Windows ownership/recovery and
packaged-app smoke run on pull requests to `master`, pushes to `master`, and manual runs.
This release gate preserves broad coverage while keeping routine develop PRs
shorter. The same release tier also runs on every push to `develop` (after each merge), as a
signal rather than a gate: no PR waits on it. A develop push lets its in-flight run finish instead
of cancelling it, and a newer push only replaces the queued one. `develop-release-signal.yml` reads
each finished develop run: a red one opens, or comments on, the single open issue titled
`develop release-tier failing` with the run link, failing jobs and commit; the next green run closes
it. Fix what it reports on `develop` with a normal PR before the next ship. CI prints slow files/cases and uploads sanitized timing reports; raw Vitest JSON stays in
runner temp because failure messages could contain sensitive data. The Windows E2E job sets
`VOCS_CODE_E2E_WEB_PREBUILT=1` only after `npm run build`, so `e2e.web-dashboard` consumes the
validated prebuilt web bundle instead of building it again. Standalone runs still build it.
Paid/live tiers remain manual.

### Static checks

`npm run lint` runs locally and in the CI `static` job after `npm run typecheck`. It runs the
escape-hatch budget and import graph checks first (`npm run lint:static`), then runs Oxlint only
if both checks pass. The static checks scan production files on disk even when `test:changed`
doesn't select their Vitest suites. Arguments after `--` go directly to Oxlint. For machine-readable
stdout, use `npm --silent run lint -- --format=json`: static reports go to stderr, and if a static
check fails, lint exits nonzero without running Oxlint or emitting JSON.

- **Type-aware linter**: `oxlint --type-aware --report-unused-disable-directives` scans `src/`, `relay/src/`, `tests/`, and `scripts/` with `.oxlintrc.json`.
  - Catches async/promise bugs (`no-floating-promises`, `await-thenable`, `only-throw-error`, `prefer-promise-reject-errors`, `return-await`), control-flow/determinism issues (`switch-exhaustiveness-check`, `require-array-sort-compare`, `no-unsafe-finally`, `eqeqeq`), React 19 purity/immutability/hook rules in `src/renderer` and `src/web`, and Vitest focus/poll rules in `tests/`.
  - `npm run lint:fix` applies safe Oxlint auto-fixes; it doesn't run the static checks.
- **Diff-scoped lint advisor**: `npm run lint:suggest` (`scripts/lint-suggest.mjs`, tested by `tests/lint-suggest.test.ts`).
  - Advisory (exits 0 by default; `--strict` exits 1, `--quiet` stays silent when clean). Inspects only touched files (or explicit file paths) for local ratchet debt, determinism smells (bare `.sort()`, unpinned `localeCompare`/`toLocale*String`/`Intl`, ambient clock/RNG in `src/shared/`, unsorted `Object.keys`/`Object.entries` near serialization/hashing), React array-index keys, deep relative imports, and budget slack.
  - `.claude/settings.json` wires `scripts/post-edit-lint.mjs` on `PostToolUse` (`Edit|Write`) so agents get immediate single-file lint and determinism feedback during editing.
- **Escape-hatch budget**: `scripts/static-budget.mjs`, also covered by `tests/static-budget.test.ts`.
  - It counts escape hatches in production code (`src/`, `relay/src`, no tests) with the
    TypeScript AST:
    - `as unknown as` casts, non-null assertions, swallowing `.catch(() => undefined | null | …)`
      and comment-only catch blocks (ratcheted both globally and per-file in `fileCeilings`, so
      removing an escape hatch in one file cannot subsidize adding one in another);
    - `any`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, empty catch blocks, dead
      `eslint-disable` comments, and `console.*` outside the logger.
  - The ceilings live in `scripts/static-budget.json`. The last eight are held at zero.
  - A count above its global or per-file ceiling fails and names the offending files.
  - When counts fall, `node scripts/static-budget.mjs --update` lowers both global and per-file
    ceilings, and never raises one. Raising a ceiling is a hand edit with a reason in the PR.
- **Import graph**: `scripts/check-imports.mjs`, also covered by `tests/import-graph.test.ts`.
  - It resolves imports through the TypeScript resolver and the owning tsconfig. An unresolved
    specifier that matches a `paths` alias is reported as a missing import, not treated as a package.
  - It fails on a runtime import cycle. `import type` does not count; `import { type X }` does,
    because `verbatimModuleSyntax` keeps it.
  - It enforces the layers:
    - `src/shared` imports only `src/shared` among local TypeScript modules;
    - `src/shared`, `src/renderer`, and `src/web` never load `node:*`, Node built-ins, or `electron`
      (including subpaths) through runtime imports; whole-declaration type-only imports are allowed;
    - `src/renderer` and `src/web` never import `src/main` or `src/preload`;
    - `src/main/harness` never imports `electron`;
    - `src/web` takes from `src/renderer` only what `WEB_RENDERER_ALLOWLIST` lists.

### Platform-gated tests

Gate a case that only makes sense on one platform with `it.runIf` / `it.skipIf` (or `describe.*`),
written as `process.platform === 'win32'` / `!== 'win32'` or an `isWin` alias defined from it. Never
register it inside an `if`, `&&` or `?:`: a case that is never registered never shows up as skipped,
so the skip checks can't see it and nothing proves it runs anywhere. `tests/test-inventory.test.ts`
fails on such a registration, and on a platform gate in any other form. A deliberate exception needs a
`// conditional-registration: <reason>` comment on the line above; the E2E suites use it because the
E2E guard fails any skipped case and release E2E runs on Windows.

The offline checks (`test:pr`, the Windows offline job) accept only declared skips: a case gated to
the other platform, or gated on an opt-in variable. Any other skipped case fails. The Windows
ownership and recovery job runs every offline file with a Windows-only case, found from those gates
(`node scripts/test-platform-gates.mjs --windows` prints the list), plus `new-session-dialog`.
Adding a Windows-gated case adds its file to that job.

## Bundled Graphify

Run `node --test scripts/graphify-runtime.test.mjs` for the artifact locks and builder contract, and
`npm test -- tests/graph-scheduler.test.ts tests/graphify-snapshot.test.ts tests/intelligence-graphify.test.ts`
for local scheduling, committed Git inputs and cache behavior. Installer builds stage a private
Python and pinned wheels for the target from hash-verified build inputs, outside ASAR. There are no
first-run downloads. To exercise the development app with the actual parser:

```bash
node scripts/graphify-runtime.mjs prepare
npm run build
VOCS_CODE_GRAPHIFY_E2E=1 node scripts/e2e-guard.mjs tests/e2e.knowledge.test.ts
```

For the packaged Windows flow, run `npm run dist:dir -- --publish never`, then
`node scripts/graphify-smoke.mjs --packaged` and
`HARNESS_E2E_EXE="$PWD/dist/win-unpacked/Vocs Code.exe" node scripts/e2e-guard.mjs tests/e2e.knowledge.test.ts`.
The smoke executes the exact packaged worker without relying on system Python or Graphify. The
Electron suite asserts default-on indexing, committed paths in Evidence, and project opt-out.
A dev run without a staged worker checks fallback instead. There are no provider keys or live model calls.
The path-filtered `graphify-bundle.yml` runs the packaged worker natively on Linux x64 and both Mac
architectures, and verifies Mac signatures. It does not publish assets or run the full release suite.

### Knowledge benchmark

Run `node scripts/benchmark-knowledge.mjs` after staging Graphify and building as above. It measures
first index, unchanged restart, a commit refresh and ranked Evidence retrieval on pinned Vocs Code,
plus transcript-index reuse and Local versus Off recall on synthetic sessions. It takes several
minutes, starts no real model, and prints the paths to `desktop.json` and `history.json`. Use
`--history-only` to run the latter without a desktop build. This is opt-in measurement, not a CI
latency gate. See the [reference report and methodology](KNOWLEDGE-BENCHMARK.md).

## Coverage rules for high-risk paths

Beyond the ordinary regression test, these areas carry a required test shape:

- **Session lifecycle** — a scripted/fake adapter with the real `SessionManager` and `SessionStore`,
  including streaming, stop/error, teardown, and restart.
- **Permission changes** — tested through dispatch to prove denied operations never execute,
  including dangerous commands, outside-workspace paths, and symlink/junction escapes.
- **IPC changes** — exercise the registered handler with mocked privileged dependencies so invalid
  ids/paths cannot reach them.
- **Persistence changes** — include failure injection and recovery after a failed write.
  `tests/support/disk-full.ts` injects a realistic disk-full (a raw `fs.writeFile` truncates its
  target first). Whole-file rewrites of user data go through `writeText`/`writeJson`
  (`src/main/util/fs.ts`); `tests/atomic-persistence.test.ts` fails on any new raw
  `writeFile`/`writeFileSync` in `src/main` that is not on its reviewed allowlist.
- **Adapter changes** — cover normalized events, completion/error, cancellation, and resume or
  stale-session recovery.

## Live suites (provider credit or a logged-in runtime)

```bash
HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=codex,codex-exec,cursor,pi,claude,acp,antigravity,native,native-tools npx vitest run tests/smoke.live.test.ts
# Fast opt-in, on a model this account's runtime actually advertises (premium usage).
HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=codex,codex-exec,pi HARNESS_SMOKE_MODEL=gpt-6-astra HARNESS_SMOKE_FAST_MODE=1 npx vitest run tests/smoke.live.test.ts
HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=claude HARNESS_SMOKE_MODEL=claude-opus-5 HARNESS_SMOKE_FAST_MODE=1 npx vitest run tests/smoke.live.test.ts
# ACP against a different agent preset (dsh is the default)
HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=acp HARNESS_SMOKE_ACP_AGENT=claude-agent-acp npx vitest run tests/smoke.live.test.ts
HARNESS_SMOKE=1 HARNESS_SMOKE_RESUME=1 HARNESS_SMOKE_ONLY=codex,pi npx vitest run tests/smoke.live.test.ts  # resume round-trips (two turns per harness)
# A real model chooses Pi's structured question tool and receives an exact choice plus context.
HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=pi HARNESS_SMOKE_QUESTIONS=1 npx vitest run tests/smoke.live.test.ts -t 'pi asks a structured question'
HARNESS_E2E=1 HARNESS_E2E_HARNESS=native npx vitest run tests/e2e.electron.test.ts
HARNESS_E2E=1 npx vitest run tests/e2e.approval.test.ts
```

Run the matching live smoke or e2e whenever `src/main/harness/**` changes. Live smoke assertions must
require an exact successful response, one completed turn, a final idle status, and no error/stopped
outcome; requested but unavailable harnesses fail loudly instead of reporting a green skipped run.
The live suites need the corresponding runtime installed and logged in, and they spend real API
credit. If the runtime is unavailable, record the gap and leave the PR open unless it has a valid
[owner waiver](RELEASING.md#owner-waiver-for-manual-live-checks).

`HARNESS_SMOKE_MODEL` overrides the model without editing the user's CLI configuration; use an
account-advertised id. `HARNESS_SMOKE_FAST_MODE=1` explicitly requests premium speed and refuses
an observed standard fallback or unavailable state. `requested` is accepted only where the runtime
cannot report the actual served tier, not treated as proof of activation. Provider/account failures
stay failures, including Claude organizations without Fast permission. Offline Fast coverage lives
in `session-fast-mode`, `fast-mode-adapters`, `pi-fast-mode`, `fast-mode-ui` and the registered
handler tests; `e2e.models` drives both user controls and persistence without spending credit.

### Pi OAuth parity (manual sign-in, two live prompts)

Run this only with approval to use a test account. Start with Pi 1.8.0 and a separate Pi profile;
never copy credentials from your regular profile or include them in logs. The example uses a model
from the `openai-codex` catalog and does not request paid Fast mode. On macOS or Linux:

```bash
pi_bin=/absolute/path/to/pi-1.8.0
profile=$(mktemp -d "${TMPDIR:-/tmp}/vocs-pi-oauth-XXXXXXXX")
profile=$(cd "$profile" && pwd -P)
printf '%s\n' '{"retry":{"enabled":false}}' > "$profile/settings.json"
PI_CODING_AGENT_DIR="$profile" PI_TELEMETRY=0 "$pi_bin" --offline
# In Pi, run /login for ChatGPT Subscription, note a listed model ID, then quit.
model=replace-with-a-listed-model-id
env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" \
  PI_CODING_AGENT_DIR="$profile" PI_OFFLINE=1 PI_TELEMETRY=0 \
  HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=pi HARNESS_SMOKE_PI_OAUTH_PARITY=1 \
  HARNESS_SMOKE_PI_BIN="$pi_bin" HARNESS_SMOKE_MODEL="$model" \
  npm run test:smoke -- -t 'Pi OAuth parity:'
```

Require **two passing cases**, one per runtime. Pi reads its own `auth.json`; the test does not read
its contents or use the Vocs Code key vault. This verifies authenticated discovery and a real turn
from a shared sign-in. It does not prove live token refresh unless the lane started with an expired
access token and Pi renewed it. For refresh proof, run each lane with its own already-expired test
sign-in (`-t 'Pi OAuth parity: cli'` and `-t 'Pi OAuth parity: sdk'`) so one run cannot refresh for the
other. Record the result and head SHA, not the tokens. Remove the disposable profile after testing.

## Packaged-app checks

Run `npm run dist:dir` plus the relevant suite against `HARNESS_E2E_EXE` for changes to packaging,
native modules, bundled runtime resources, or production startup:

```bash
# The same flow against the packaged app, which proves node-pty loads from the unpacked asar
npm run dist:dir && HARNESS_E2E=1 HARNESS_E2E_EXE="$PWD/dist/win-unpacked/Vocs Code.exe" npx vitest run tests/e2e.terminal.test.ts
```

The Windows `packaged-smoke` CI job runs after the full offline and no-provider E2E gates on PRs
to `master`, pushes to `master` or `develop`, and manual CI dispatches — not routine develop PRs. It builds an
unpublished unpacked app and runs `e2e.packaged` through the no-skip guard. The suite uses a fresh
user-data directory, disables the live updater, and checks the packaged identity, renderer paint,
preload/core IPC (`app:info`, `sessions:list`), and a clean process exit, with bounded timeouts.
Failure screenshots and main/renderer logs are uploaded as `packaged-smoke-failure`.

```bash
npm run dist:dir -- --publish never
HARNESS_E2E_EXE="$PWD/dist/win-unpacked/Vocs Code.exe" node scripts/e2e-guard.mjs tests/e2e.packaged.test.ts
```

This checks startup under the packaged layout, not installer UX, code signing or notarization,
every bundled SDK/resource, or an actual updater install. Tag-triggered `release.yml` publication
is a separate workflow, but its `verify-tag` job refuses to build unless this CI run passed on the
tagged master commit (see [RELEASING.md](RELEASING.md#release-tag-gate)).
At minimum, also verify the affected feature; terminal-only coverage does not prove every unpacked
SDK or copied resource loads.

## Keeping the suites alive

E2E upkeep ships with the change. Use the [change → suite table](#which-suite-a-change-must-keep-passing).

- If your change touches a surface an existing suite drives, update and run that suite in the same
  PR; do not merge until it passes. Add a suite for a new user-visible flow that none covers. The
  other suites run in the release tier.
- **Narrow manual exception:** If the actual changed surface isn't practical to automate, exercise
  it in an isolated build and record why automation isn't practical, the exact steps, and the
  observed result in the PR. A native dialog may qualify; difficulty writing a test, missing
  credentials, or an unavailable runtime doesn't. Manual proof doesn't replace an affected
  automated suite. If the required proof cannot be run, leave the PR open.
- Every suite self-skips unless its env gate is set, so `npm test` alone reports them all skipped and
  proves nothing. `scripts/e2e-guard.mjs` (behind `test:e2e:ci`) sets the gates and then fails the
  run if a named suite was skipped or collected no tests. It also refuses a stale `out/`. Run
  the build and guard as separate commands (PowerShell 5.1 has no `&&`); a before-and-after E2E
  proof needs a build on both sides.
- Isolate the app and harness homes (`isolatedEnv` in suites). Never drive the owner's running
  dev or installed app or run `npm install`/`npm ci` while one is running: it locks binaries.
  For a manual renderer check, Playwright `connectOverCDP` can attach to the isolated build
  launched with `--remote-debugging-port`; native dialogs need proof on the native surface.
- Shared launch/seed/dialog steps live in `tests/e2e-ui.ts`. Reach for them instead of copying the
  dance into a new suite — duplication is what let one sidebar change break four suites at once.
- Enter the UI through roles, labels or `data-testid`. The sidebar's own "new folder" button opens a
  **native** directory chooser Playwright cannot drive, so `seedSettings()` puts the project into
  `settings.folders` and the suites click that folder's own new-session button instead.
- Screenshot checks compare decoded pixels with a tolerance (`pixelDelta`), never a file hash:
  antialiasing drifts by ±1 between paints, and a hash turns that into a phantom failure.
- Restart claims require quitting and relaunching Electron with the same `VOCS_CODE_USER_DATA`, then
  checking exact transcript/configuration state. A renderer reload alone proves only renderer
  reattachment.
- Terminal continuity checks retained output/state and a successful post-reload command, not just tab
  count.

## Packaging gotchas

- `@lydell/node-pty` and its N-API/ConPTY binaries must stay unpacked from the asar (`electron-builder.yml`); never bundle them.
- `npm run dist:dir` + `HARNESS_E2E_EXE="dist/win-unpacked/Vocs Code.exe"` is how packaged-app regressions (asar, native modules) are caught.
- `NODE_ENV=production` may be set in some environments, which would make a plain `npm install` omit every devDependency; the repo's `.npmrc` (`include=dev`) keeps them. electron-builder lists the packaged tree with `--include prod --omit dev` on its command line, so packages stay production-only (`tests/npmrc.test.ts`). If `typecheck`/`test`/`build` still report missing modules, run `npm install --include=dev`.
