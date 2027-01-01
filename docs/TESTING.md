# Testing & Verification Reference

Commands are the `package.json` scripts; the tools under `scripts/` carry their usage in their
headers. The always-on rules are in [`AGENTS.md`](../AGENTS.md); the
[feature map](../.vstack/feature-map.md) and [policy](../.vstack/policy.json) tell playbooks and `vstack` which verification layers apply.

## Verification tiers

Tier triggers, jobs and required check names: [`ci.yml`](../.github/workflows/ci.yml) and
[`develop-release-signal.yml`](../.github/workflows/develop-release-signal.yml), pinned by
`tests/ci-workflow.test.ts`.

- A `develop` PR that changes only documents runs just the PR text and documentation link checks; the
  required checks still report pass or fail. The [scope script](../scripts/document-only-scope.mjs)
  holds the list: `README.md`, `CHANGELOG.md` and `docs/**/*.md`, except documents another check reads
  and agent instructions. Anything else in the diff runs the full PR tier. When a test or script
  starts to read a document, take that document off the list. Every job reads the scope itself, so
  nothing waits for that answer; `typecheck · test · build (ubuntu)` fails if a job stopped early on
  any other PR.
- A `develop` PR that changes bot code, or a file the bots E2E test depends on, runs
  `tests/e2e.bots.test.ts` on Windows before merge, in **Windows bots E2E (offline)**. The
  [scope script](../scripts/bots-e2e-scope.mjs) finds those files from the imports and runs the test
  when it can't tell. On other `develop` PRs the job says "not applicable" and builds nothing. Every
  other run covers the test in its E2E shards. Two machines each run half of its tests, and the
  required check passes only if both did. The [split](../scripts/e2e-guard-parts.mjs) is worked out from
  the suite itself, so a new test needs no entry; [the times](../scripts/e2e-guard-times.json) only
  balance the halves. Run one half with `VOCS_CODE_TEST_PART=1/2`, and all of it without.
- **test matrix (report only)** closes every CI run. It says which expected test groups really ran: system, shard, tests
  run and skipped, for this commit. A group is not confirmed if its report is missing, doubled, about another commit or
  system, or has no tests, or if tests were skipped that should run. It is not a required check and never fails a run.
  [The list](../scripts/matrix-expected.json) and [the script](../scripts/matrix-check.mjs) come from the target branch, so a
  PR that adds, renames or splits a test job shows as incomplete until it is merged. Change the list in the same PR.
- Before pushing a code or tooling patch to a PR branch (including a draft or CI fix), run the full
  `npm run lint` and fix lint failures first.
- Verify the final patch before marking the PR ready for review, except for checks covered by a
  valid owner waiver. A local commit can come first. Rerun affected checks if the final patch
  changes; reuse the full lint result if its inputs haven't changed.
- If proof is missing, name the gap and follow the [merge hold rules](RELEASING.md#merging-integration-prs).
- An [owner waiver for manual live checks](RELEASING.md#owner-waiver-for-manual-live-checks) leaves
  the verdict `INCONCLUSIVE`; link the owner's comment in **Verification**.
- Failures the release gate finds are fixed on `develop` with a normal PR before the ship PR merges.
- A deliberate `node scripts/strict-index-ratchet.mjs --accept` needs its reason in the PR.

### Before marking a develop PR ready for review

1. **Contained change:** Run the new/edited offline tests and the named tests for the affected area
   together (`npx vitest run tests/<file>.test.ts [other exact files]`).
2. **Shared contract, uncertain scope, or toolchain change:** Run `npm run test:changed`
   (`-- --list` shows the selection first). Still run required tests not in the list: Vitest's
   import graph can't see every subprocess input, disk fixture, or opt-in suite.
3. **Final code/tooling diff:** Run the checks the [check plan](#playbook-verification-tools)
   requires. Don't run the full release tier for a routine PR.

- For behavior changes, show the regression test failing before the change and passing after it.
- Assert user-visible outcomes and production boundaries, not just helper results or internals.
- An assertion that runs only inside `.catch()` is invalid: unexpected success could skip it.
- Where duplication, retries, or partial writes are risks, check exact terminal states and counts.

## Unused code

`npm run lint` runs [`scripts/unused-code.mjs`](../scripts/unused-code.mjs): `knip` looks for exports, types,
files and dependencies nothing uses, and only a finding that is not in
`scripts/unused-code.json` fails.

- The list holds names, not files, so moving code doesn't change it. After removing unused code, run
  `node scripts/unused-code.mjs --update`. To keep something unused, add its name by hand and say why in the PR.
- A file that is loaded by path or by name goes under `entry` in `knip.jsonc`, not on the list.
- Code that only a test uses counts as used, and so does an export its own file uses. CSS is not checked.
- The owner declined `oxfmt` and `@vitest/coverage-v8` when approving `knip` (issue #857).

## Playbook verification tools

`vstack` (`vstack plan`, `vstack verify`, `vstack gate`, `vstack replay`) evaluates
[`.vstack/policy.json`](../.vstack/policy.json), paired with repo-specific checks
[skill-pack version](../scripts/skill-pack-version.mjs) and
[Builder lifecycle scope](../scripts/builder-lifecycle-scope.mjs). Hand-off format:
[portable verification records](VERIFICATION-RECORDS.md).

For an ordinary `develop` PR, follow the [develop checklist](../.vstack/merge.md#develop-checklist).
Use the saved plan and verification report, not the `gate` output (which does not run tests).
Document any existing conditional skips separately from tests that passed. Signatures and
the listed unrun provider checks are advisory on that path, not on `master` or releases.

After a hard kill of a replay, remove only the stranded worktrees created by `vstack replay` with
`git worktree remove` from the source repo (use `--force` for a dirty replay checkout), then
`git worktree prune` if a checkout is already gone. Before deleting a temp folder recursively on
Windows, unlink any `node_modules` junction first (plain `rmdir` without `/s` in `cmd.exe`):
PowerShell 5.1 `Remove-Item -Recurse` follows junctions and could delete the linked dependencies.

### Offline integrated acceptance

Multi-slice feature specs define an integrated acceptance check (and `vstack`'s own repo owns the
engine/skill acceptance suite).

## Which suite a change must keep passing

`vstack plan --base <sha> --candidate <sha>` lists the suites a diff requires, from
[`.vstack/policy.json`](../.vstack/policy.json); `npm run test:changed -- --list` lists
the affected offline tests; `node scripts/e2e-guard.mjs <suite files>` runs E2E suites. CI jobs and
check names: see [Verification tiers](#verification-tiers).

Run the offline tests for the area you changed, and extend and run the E2E suite when the change
affects a flow it drives. Add a suite for a new user-visible flow with no coverage; don't run the
full E2E inventory by default.

Coverage these areas must retain:

- **Onboarding and setup recovery:** draft/save failure recovery, unknown sign-in, catalog fallback,
  stale-response, owner-main-frame dispatch and restart. Use isolated, existing vendor homes and
  APPDATA directories; no live OAuth or paid prompts.
- **Google Antigravity:** every permission mode at dispatch (Plan denials, one-time grants only),
  stalled-prompt recovery, and a resumed signed-in Gemini session.
- **Vocs Harness:** the vh mode sent for every tier, at start and mid-turn, and vh stopped when it isn't
  confirmed; protected files prompting below Full access; plan review; a resumed session's spend counted once.
- **pi harness:** steering keeps shell/foreground-child cancellation with no late write, successful
  exactly-once redirection, queued images/FIFO order, rapid steers, natural completion, late dialogs,
  disposal, and delayed stats. Desktop subagent Stop/Steer must reach the child through its
  acknowledged control, never as a parent message or interrupt.
- **Pi global settings:** concurrent-write/reload, write-failure recovery, prompt-byte-budget,
  pending-draft and stale-response regressions.
- **Project knowledge and intelligence:** the real stdio-to-loopback boundary, collection isolation,
  revoked/forgotten records and quit/relaunch; topical recall as cited history, review-only draft
  persistence and approval, no background model requests; opt-out, and drafts never enter the digest
  before review; Knowledge Usage opt-in, exact separate Evidence/MCP counts, owner-only feedback,
  content-free persistence and reset through restart.
- **Vocs account:** owner-frame IPC, no-secret state, cancellation/retry/expiry/account-switch,
  vault-before-use rotation, offline-versus-ended refresh outcomes and no automatic tool
  authorization. No suite contacts a real issuer.
- **Vocs MCP Hub:** the Hub token stays out of every harness-visible value, the vault write comes
  before first use, and there is no request at launch. No suite contacts mcp.vocs.io.
- **Remote controller MCP:** the separate gateway repos own their OAuth/consent tests; actual
  Dots/Muse and two real computers are rollout gates, not implied by offline success.
- **Web dashboard:** review `tests/artifacts/web-dashboard-*.png` after web visual changes.
- **Vocs Bots:** a bot's chat changes nothing in any mode; who started a turn decides what it may do; a merge needs your
  click, your go-ahead for that job or the bot's switch, only at the reviewed commit, and never over something you wrote since; an update survives a failed turn or a closed app
  and is told once; a queued message never changes whose turn is running; cleanup never removes work that didn't land without a
  restore point, or a folder another session works in; its chat shows only the conversation, and never hides an answer, a card, a question or an error;
  jobs run at the bot's own effort, and only a turn that answers you can go above it;
  what still runs in the background is shown on the job and holds nothing up; a job that stands still wakes its bot once, and a quiet one that works never does; a usage
  limit makes everything on that account wait and go on by itself, a job you stopped never does, and one that waits for a limit is never called stuck; a finished job that
  keeps its work asks for nothing, forgotten files do, and neither is removed without your word and a restore point; bots loaded from the last good copy are all there, and nothing starts, is sent or merges until you say so; a job's commit is reviewed in read-only copies, for defects and for your criteria, repaired once for both and rechecked; its card shows what exactly holds its pull request, reads that only when opened, and never shows unknown as passed. `tests/e2e.bots.test.ts` runs real
  Claude Code against a scripted model; set `VOCS_CODE_E2E_BOTS_HARNESS=pi` to run its first journey, B-52 and the usage limit on an installed Pi.
- **Closing with work running:** closing asks first while anything is at work, and never holds up Windows, an update or
  an automated run. E2E runs (`VOCS_CODE_E2E_UI`, `HARNESS_E2E`) skip the question unless `VOCS_CODE_CLOSE_WARNING=1`,
  so a suite that sets it has to answer the dialog or end the process itself: Playwright's `app.close()` waits for ever.
  `tests/e2e.closing.test.ts` closes, crashes and reopens the real app, and sends it what Windows sends at shutdown.
- **Pictures in an answer:** a question card takes pictures only when the adapter says it can deliver them (`acceptsImages`), so one is never taken and
  then lost; a skip sends none, a failed send keeps them, and the saved answer holds file references, not image data. `tests/question-response.test.ts` and
  `tests/approval-card.test.tsx` cover the rules; `tests/e2e.pi-tools.test.ts`, `tests/e2e.pi-sdk.test.ts` and `tests/e2e.bots.test.ts` prove the model gets the picture.
  The bots one also runs on an installed Pi with `VOCS_CODE_E2E_BOTS_HARNESS=pi`.

Opt-in runs:

- **Shared Skills:** run the separate [live Shared Skills smoke](SHARED-SKILLS.md#verification) to
  certify logged-in runtimes.
- **Dictation downloads, the pinned whisper.cpp release or the server launch:**
  `VOCS_CODE_WHISPER_INTEGRATION=1 npx vitest run tests/dictation-whisper.integration.test.ts`
  (add `VOCS_CODE_WHISPER_COMPUTE=gpu` on a Windows NVIDIA machine for the CUDA build).
- **pi harness (`harness/pi.ts`, `resources/pi/**`):**
  `VOCS_CODE_PI_INTEGRATION=1 VOCS_CODE_E2E_UI=1 npx vitest run tests/pi-steering.integration.test.ts tests/pi-tool-compatibility.integration.test.ts tests/pi-subagents.integration.test.ts tests/pi-subagent-control.integration.test.ts tests/pi-questions.integration.test.ts tests/e2e.pi-tools.test.ts`.
- **Pi main chat (SDK and CLI modes):** use the same Pi 1.8.0 npm installation and isolated profiles, without live authentication.
  Run `VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent node scripts/e2e-guard.mjs tests/e2e.pi-sdk.test.ts`.
  Repeat with `HARNESS_E2E_EXE` pointing to the packaged app to check bundled Pi resources. On
  Windows, the package dir can be a local install (`node_modules/.bin/pi.cmd`) or the app's own
  `npm install -g --prefix` install (`<appRuntimeDir>/pi-sdk/<version>/node_modules/@earendil-works/pi-coding-agent`,
  shim at `<prefix>/pi.cmd`). `e2e.pi-tools` still uses Pi 0.85.1 to check CLI wrappers and arguments.
- **Reviewer on Pi (no Electron, no credit):**
  `VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent npx vitest run tests/review-pi-escape.test.ts`.
  A scripted model tries to leave the review copy through the real Pi 1.8.0, SDK and CLI, with a profile that adds a tool,
  a skill, context, a server and extensions. Set `VOCS_CODE_PI_PACKAGE_DIR` to try another CLI version. Without either it is skipped;
  `tests/review-pi-gate.test.ts` checks the gate, the launch and what holds a review without Pi. The same variables add
  the real Pi to `tests/review-pi-service.test.ts` (a whole review of a Pi job) and `tests/review-pi-repair.test.ts` (what
  confirms a repair); `VOCS_CODE_RECORD_PI=1` then also saves `tests/fixtures/review/pi-repair.json` again. Tried with
  CLI 0.85.1, 1.8.0 and 1.12.0. Another version runs only if Pi confirms the gate at start; 0.74.0 refuses to start and is sent nothing.
- **Pi SDK child checks (no Electron):**
  `VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent npx vitest run tests/pi-sdk-runtime.test.ts tests/pi-sdk-worker.test.ts tests/pi-background-parity.integration.test.ts`.
  These cover Fast request fields, trust on reload, direct and nested native MCP resource approvals,
  and background child completion against local fixtures, not live Fast service or OAuth. The
  `pi offline` smoke takes the same variable and reports skipped, not passed, without it.
- **Context observer parity (CTX-01, no Electron):**
  `VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent npx vitest run tests/context-observer.integration.test.ts`.
  Runs the same approved-write tool loop through the real Pi 1.8.0 SDK worker with the read-only context observer off and on, compares every request body a loopback provider receives, and checks one metadata record per model call with no secret sentinel in any record. The observer's unit and adapter cases in `tests/context-trace.test.ts` run without the SDK.
- **Context benchmark (CTX-M2, no Electron):**
  `VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent npx vitest run tests/context-benchmark.integration.test.ts`.
  Runs every offline fixture task twice through the real Pi 1.8.0 SDK worker and requires every run to pass with identical behaviour digests and content-free traces. It also drives writes outside the project through Pi's approval dispatch and checks they are denied and never land, and checks that resume refuses foreign, edited or emptied runs and recovers an interrupted one. The dry-run case, the fake-SDK cases (unsupported SDK, mixed SDKs, unreadable ledger) and `tests/context-benchmark.test.ts` run without the SDK. The runner itself is `node scripts/benchmark-context.mjs` ([guide](CONTEXT-BENCHMARK.md)).
- **Vocs Engine Pi worker (no Electron):**
  `VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent npx vitest run tests/engine-worker.integration.test.ts`.
  Checks allow, deny and stop at a held write against the scripted Pi 1.8.0 provider and verifies that fake credentials never reach Pi. The auth-store refusal case runs without the SDK.
- **Vocs Engine CLI with offline Pi (Windows or Linux, Node 22 and Pi SDK 1.8.0):**
  `VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent node scripts/engine-check.mjs pi`.
  Proves a completed scripted read, process cleanup, and allow-once and deny of a real disposable write across CLI reconnect. The worker preload and Pi extension observe that neither process attempted an outbound connection or lookup through the hooked Node network APIs during the run, from probe installation through exit. This is not a packet-level guarantee. The normal Rust suite reports these cases as ignored.
- **Vocs Engine provider readiness (ENG-09):** `node scripts/engine-check.mjs readiness` builds the real worker and CLI on Windows or Linux and checks invalid authentication with fake CLIs only, no turn dispatch and no secret leakage. The normal Rust suite leaves this case ignored.
- **Vocs Engine package (ENG-01, ENG-08):** `node scripts/package-engine.mjs` builds the standalone package under `dist/engine-package/`, then `node scripts/engine-smoke.mjs dist/engine-package/vocs-engine-<version>-<os>-<arch>` smokes a copy outside the checkout with a disposable home and a fake desktop profile. No network or provider. Add `--package <package-dir>` to `engine-check.mjs test`, `pi` or `readiness` to run the CLI suites against the package's binary and worker instead of the Cargo build. CI runs the package, the smoke, and `test` and `readiness` with `--package` on Windows and Linux in `engine-core.yml`; see [ENGINE.md](ENGINE.md).
- **No app left behind:** `tests/e2e-ui.ts` loads `tests/support/app-guard.mjs`, which ends the apps a test process started once
  that process is gone, even when it was cut off. A script that launches the app itself has to import it too. Still close every app
  in `afterEach`: starting another one over the same variable loses the first.
- **Quiet Electron runs:** leave `VOCS_CODE_E2E_VISIBLE` unset. Both suite gates use the built
  renderer, not an inherited `ELECTRON_RENDERER_URL`. Windows and Linux show an inactive window
  outside every display. macOS prohibits app activation before ready and leaves its window hidden,
  non-focusable and ignoring mouse input. Playwright still drives the renderer directly. Setting
  `VOCS_CODE_E2E_VISIBLE=1` requests visible debugging and bypasses quiet assertions; never use
  it as a fallback or as evidence that quiet mode works.
- **macOS desktop check:** on an isolated hosted Mac after `npm run build`, run
  `swift tests/support/quiet-mac.swift tests/e2e.doctor.test.ts`. This wraps the normal guard,
  listens for app activation and samples on-screen windows and the frontmost app from before
  launch through screenshots, clicks, typing, restart and exit. It needs a logged-in desktop.
  A final bounds check alone cannot detect a transient flash or focus change.
- **Knowledge benchmark:** `node scripts/benchmark-knowledge.mjs --help`; reference results in
  [KNOWLEDGE-BENCHMARK.md](KNOWLEDGE-BENCHMARK.md).
- **Before and after speed comparison:** `node scripts/benchmark-abba.mjs --plan <plan.json>` compares two
  prebuilt versions ([guide](ABBA-BENCHMARK.md)). `tests/benchmark-abba.test.ts` checks it with made-up
  timings and measures nothing.
- **Would the tests notice?** `node scripts/mutation/run.mjs` breaks one decision of the review, verification and merge
  code at a time, in a copy, and runs the test that has to fail ([list](../scripts/mutation/list.mjs)). By hand, not in CI.

### Platform-gated tests

`scripts/test-platform-gates.mjs` (rules in its header), enforced by `tests/test-inventory.test.ts`.

## Coverage rules for high-risk paths

Beyond the ordinary regression test, these areas carry a required test shape:

- **Session lifecycle** — a scripted/fake adapter with the real `SessionManager` and `SessionStore`,
  including streaming, stop/error, teardown, and restart.
- **Permission changes** — tested through dispatch to prove denied operations never execute,
  including dangerous commands, outside-workspace paths, and symlink/junction escapes.
- **IPC changes** — exercise the registered handler with mocked privileged dependencies so invalid
  ids/paths cannot reach them.
- **Persistence changes** — include failure injection and recovery after a failed write
  (`tests/support/disk-full.ts`; raw-write allowlist in `tests/atomic-persistence.test.ts`).
- **Adapter changes** — cover normalized events, completion/error, cancellation, and resume or
  stale-session recovery.

## Live suites (provider credit or a logged-in runtime)

`HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=<harness> npm run test:smoke`; the other `HARNESS_SMOKE_*`
switches are read in `tests/smoke.live.test.ts`.

- For an authorized Pi provider round-trip, also set `HARNESS_SMOKE_PI_LIVE=1`. Without it, the
  default Pi case is a local readiness check, not evidence of a provider response.
- Live smoke assertions must require an exact successful response, one completed turn, a final idle
  status, and no error/stopped outcome.
- If the runtime is unavailable, report the gap. Only the listed provider checks are advisory for ordinary
  `develop` PRs. For other required checks, follow the [merge holds](RELEASING.md#merging-integration-prs).
- Deployed relay checks: after an authorized relay deploy, run the
  [live verification checklist](RELAY.md#live-verification). Never run it against a shared account
  without authorization, and remove any test computer it registers from **Settings → MCP control**.
  The paired-browser smoke (`test:remote-live`) was retired with paired-browser access.

### Pi OAuth parity (manual sign-in, two live prompts)

Run this only with approval to use a test account. Start with Pi 1.8.0 and a separate Pi profile;
never copy credentials from your regular profile or include them in logs. The example uses an
`openai-codex` model and does not request paid Fast mode. On macOS or Linux:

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
  HARNESS_SMOKE=1 HARNESS_SMOKE_ONLY=pi HARNESS_SMOKE_PI_LIVE=1 HARNESS_SMOKE_PI_OAUTH_PARITY=1 \
  HARNESS_SMOKE_PI_BIN="$pi_bin" HARNESS_SMOKE_MODEL="$model" \
  npm run test:smoke -- -t 'Pi OAuth parity:'
```

Require **two passing cases**, one per runtime. For refresh proof, run each lane with its own
already-expired test sign-in (`-t 'Pi OAuth parity: cli'` and `-t 'Pi OAuth parity: sdk'`) so one
run cannot refresh for the other. Record the result and head SHA, not the tokens. Remove the
disposable profile after testing.

## Packaged-app checks

CI's packaged smoke is the `packaged-smoke` job in `ci.yml` (`tests/e2e.packaged.test.ts`).

- Run `npm run dist:dir` plus the relevant suite against `HARNESS_E2E_EXE` for changes to packaging,
  native modules, bundled runtime resources, or production startup. At minimum, also verify the
  affected feature; terminal-only coverage does not prove every unpacked SDK or copied resource loads.
- `@lydell/node-pty` and its N-API/ConPTY binaries must stay unpacked from the asar
  (`electron-builder.yml`); never bundle them.

## Keeping the suites alive

E2E upkeep ships with the change.

- **Narrow manual exception:** If the actual changed surface isn't practical to automate, exercise
  it in an isolated build and record why automation isn't practical, the exact steps, and the
  observed result in the PR. A native dialog may qualify; difficulty writing a test, missing
  credentials, or an unavailable runtime doesn't. Manual proof doesn't replace an affected
  automated suite. If the required proof cannot be run, leave the PR open.
- Run the build and guard as separate commands (PowerShell 5.1 has no `&&`).
- Isolate the app and harness homes (`isolatedEnv` in suites); every launch gets its own
  `VOCS_CODE_USER_DATA`. Never drive the owner's running dev or installed app or run
  `npm install`/`npm ci` while one is running: it locks binaries.
- For a manual renderer check, Playwright `connectOverCDP` can attach to the isolated build launched
  with `--remote-debugging-port`; native dialogs need proof on the native surface.
- Shared launch/seed/dialog steps live in `tests/e2e-ui.ts`. Reach for them instead of copying the
  dance into a new suite.
- Enter the UI through roles, labels or `data-testid`.
- Screenshot checks compare decoded pixels with a tolerance (`pixelDelta`), never a file hash.
- Restart claims require quitting and relaunching Electron with the same `VOCS_CODE_USER_DATA`, then
  checking exact transcript/configuration state. A renderer reload alone proves only renderer
  reattachment.
- Terminal continuity checks retained output/state and a successful post-reload command, not just tab
  count.
