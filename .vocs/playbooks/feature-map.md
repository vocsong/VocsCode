# Feature map — Vocs Code

Source of truth for *which* tests and suites cover an area is
[docs/TESTING.md](../../docs/TESTING.md). This map translates those rules into playbook layers;
use the linked commands and coverage rules instead of copying them here.

## Plan and record checks

- Run `node scripts/check-plan.mjs --base <sha> --candidate <sha>` before choosing layers.
  For trusted planning, run the [base copy](../../scripts/check-plan.mjs) from the repo root,
  replacing `<base>` with the pinned base SHA and `<tmp>` with an existing temporary directory:

  ```bash
  git show <base>:scripts/check-plan.mjs > <tmp>/check-plan.mjs &&
    node <tmp>/check-plan.mjs --repo . --base <sha> --candidate <sha>
  ```

  Resolve `missingPrerequisites`; `proposed` additions don't replace required checks. When
  `plannerChanged` is true, don't rely on the advisory offline-suite selection.
- Record results using [portable verification records](../../docs/VERIFICATION-RECORDS.md).
  For fails-before proof, use `node scripts/regression-replay.mjs` with pinned SHAs and a named
  assertion; see its [header](../../scripts/regression-replay.mjs).

## Layers by change type

| Change | Layers | How |
| --- | --- | --- |
| Prose-only docs (not shipped as an app resource or fixture) | L0 | Review the diff; run any tests that read the edited docs. |
| Markdown shipped as an app resource (`resources/**`) or a test fixture | L0 L1 | Not prose-only: run the tests that read it. For `resources/skills/v*`, the TESTING.md row "Bundled v* playbook skills" lists them; editing any v* file also means bumping `SKILL_PACK_VERSION` and `SKILL_PACK_HASH` in `src/main/skill-pack-bundle.ts` for a released pack, or installed copies never update. A version bump also means refreshing `docs/playbook-flows.html` per [Playbook flows](../../docs/PLAYBOOK-FLOWS.md). |
| Contained code change | L0 L1 (+L2 if user-visible) | Use steps 1 and 3 in [develop verification](../../docs/TESTING.md#before-marking-a-develop-pr-ready-for-review); select suites from the [coverage map](../../docs/TESTING.md#which-suite-a-change-must-keep-passing). |
| Shared contract, uncertain scope, toolchain | L0 L1 (+L2 if user-visible) | Use steps 2 and 3 in [develop verification](../../docs/TESTING.md#before-marking-a-develop-pr-ready-for-review). |
| Anything user-visible in the app | + L2 | Use [E2E upkeep and the narrow manual exception](../../docs/TESTING.md#keeping-the-suites-alive). |
| Session completion ownership (`src/main/session-manager.ts`, `src/main/store.ts`, `src/main/harness/**`, `tests/session-stop.test.ts`) | + L3 | Run the [session completion ownership check](formal/session-completion-ownership.md). |
| Analytics sync clear ordering (`src/main/remote/analytics-sync.ts`, `tests/formal-analytics-sync.test.ts`) | + L3 | Run the [analytics sync clear-before-upload check](formal/analytics-sync.md). |
| Analytics sync coalescing (`src/main/remote/analytics-sync.ts`, `tests/formal-analytics-sync.test.ts`) | + L3 | Run the [analytics sync coalescing check](formal/analytics-sync-coalescing.md). |

| Updater phases (`src/main/updater.ts`, `src/main/updater-electron.ts`, `tests/formal-updater-phases.test.ts`) | + L3 | Run the [updater phases check](formal/updater-phases.md). |

| Remote terminal streams (`src/main/remote/terminal-streams.ts`, `tests/formal-remote-terminal-streams.test.ts`) | + L3 | Run the [remote terminal streams check](formal/remote-terminal-streams.md). |

| Remote terminal streams (`src/main/remote/terminal-streams.ts`, `src/shared/remote-terminal.ts`, `tests/formal-remote-terminal-streams.test.ts`) | + L3 | Run the [remote terminal streams check](formal/remote-terminal-streams.md). |
| Remote host reconnect (`src/main/remote/{host,host-pairing}.ts`, `tests/formal-remote-host-reconnect.test.ts`) | + L3 | Run the [remote host reconnect check](formal/remote-host-reconnect.md). |
| Relay client token retry (`src/main/remote/relay-client.ts`, `tests/formal-relay-client-token-retry.test.ts`) | + L3 | Run the [relay client token retry check](formal/relay-client-token-retry.md). |

| Control journal idempotency (`src/main/control/journal.ts`, `src/main/control/service.ts`, `tests/formal-control-journal-idempotency.test.ts`) | + L3 | Run the [control journal idempotency check](formal/control-journal-idempotency.md). |

| Relay control RPC (`relay/src/control-host.ts`, `tests/formal-relay-control-rpc.test.ts`) | + L3 | Run the [relay-control-rpc check](formal/relay-control-rpc.md). |
| Compaction window (`src/main/session-compaction.ts`, `tests/formal-compaction-window.test.ts`) | + L3 | Run the [compaction window check](formal/compaction-window.md). |
| Compaction exclusivity (`src/main/session-compaction.ts`, `tests/formal-compaction-window.test.ts`) | + L3 | Run the [compaction exclusivity check](formal/compaction-exclusivity.md). |
| Codex turn admission (`src/main/harness/codex-app-server.ts`, `tests/formal-codex-turn-admission.test.ts`, `tests/codex-turn-state.test.ts`) | + L3 | Run the [Codex turn admission check](formal/codex-turn-admission.md). |
| Native steer delivery (`src/main/harness/native/index.ts`, `tests/formal-native-steer-delivery.test.ts`) | + L3 | Run the [Native steer delivery check](formal/native-steer-delivery.md). |
| Session approvals (`src/main/session-manager.ts`, `tests/formal-session-approvals.test.ts`) | + L3 | Run the [session approvals check](formal/session-approvals.md). |
| Session store persistence (`src/main/store.ts`, `tests/formal-session-store-persistence.test.ts`) | + L3 | Run the [session store persistence check](formal/session-store-persistence.md). |

| Relay pairing (`relay/src/pairing.ts`, `relay/src/devices.ts`, `tests/formal-relay-pairing.test.ts`) | + L3 | Run the [relay-pairing check](formal/relay-pairing.md). |

| Relay device auth (`relay/src/devices.ts`, `tests/formal-relay-device-auth.test.ts`) | + L3 | Run the [relay-device-auth check](formal/relay-device-auth.md). |
| Relay device credential single-use (`relay/src/devices.ts`, `tests/formal-relay-device-auth.test.ts`, `tests/fake-relay.ts`) | + L3 | Run the [relay-device-auth check](formal/relay-device-auth.md). |
| Relay device revocation (`relay/src/devices.ts`, `tests/formal-relay-device-auth.test.ts`, `tests/fake-relay.ts`) | + L3 | Run the [relay-device-revocation check](formal/relay-device-revocation.md). |

| Pi input ordering (`src/main/harness/pi.ts`, `tests/formal-pi-input-ordering.test.ts`) | + L3 | Run the [Pi input ordering check](formal/pi-input-ordering.md). |

| Transcript snapshot floor (`src/main/session-{manager,types,stream}.ts`, `src/main/store.ts`, `src/renderer/src/store/sessions-slice.ts`, `tests/formal-transcript-snapshot-floor.test.ts`) | + L3 | Run the [transcript snapshot floor check](formal/transcript-snapshot-floor.md). |

| Transcript snapshot floor (`src/main/session-{manager,types,stream}.ts`, `src/main/store.ts`, `src/main/util/fs.ts`, `src/renderer/src/store/sessions-slice.ts`, `tests/formal-transcript-snapshot-floor.test.ts`) | + L3 | Run the [transcript snapshot floor check](formal/transcript-snapshot-floor.md). |
| Builder lifecycle paths | L0 L1 | The develop PR job **Windows Builder lifecycle (offline)** runs the suites selected by [`builder-lifecycle-scope.mjs`](../../scripts/builder-lifecycle-scope.mjs); use `--files` for the local list. |
| Playbook or Builder lifecycle changes | L1 integrated acceptance | `npx vitest run tests/playbook-acceptance.test.ts`; record the result separately from Slice merges. |
| Performance claims | Measurement | `../../resources/skills/vverify/benchmark.md`; opt-in benchmarks in TESTING.md (e.g. knowledge benchmark). |

## High-risk areas (blast-radius pass in review; required test shapes)

Session lifecycle, permission gating, IPC handlers, persistence, harness adapters — each has a
required test shape in TESTING.md ["Coverage rules for high-risk paths"](../../docs/TESTING.md#coverage-rules-for-high-risk-paths).

## L2 evidence

Follow [TESTING.md](../../docs/TESTING.md#keeping-the-suites-alive) for isolation, guarded E2E,
and the manual exception. Attach relevant screenshots from `tests/artifacts/` to the PR.
If the verifier's sandbox prevents a re-run, record the builder's logged proof as `builder-only`
under `vverify`. If nobody ran the required proof, L2 is INCONCLUSIVE.

## Live and opt-in checks

Required where TESTING.md calls for them (provider-credit suites, real Pi, packaged app, deployed
relay). If the runtime, credentials or platform are unavailable, the layer is INCONCLUSIVE — say so.

## L3 candidates (not yet required)

Remaining candidates for `vformal`, in priority order:
1. Wider session lifecycle coverage (startup failures, disposal races, and app restart).
2. Permission gating — a denied operation never executes.

When one is built, add its `formal/<area>.md` and mark the area L3 here.
