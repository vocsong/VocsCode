# Updater phases

**Property:** Once a newer updater phase starts, events and promise outcomes from an older underlying request cannot change or publish updater state.

**Tool:** fast-check model-based property test in `tests/formal-updater-phases.test.ts`.

**Covers:** Real `UpdateService` with fake timers and a scripted facade; the model checks published transitions, state, and request joins after every step. The facade shares in-flight checks and downloads (electron-updater 6.8.9, `AppUpdater.js:257–275,442–474`). The watchdog ends only the app phase, not the transfer. A retry that joins an existing request owns its progress and completion; a check does not own an earlier download's events. Check events precede settlement (`AppUpdater.js:400–429`); on Windows and Linux, `BaseUpdater.js:28–35` emits download completion in the download callback. Includes request failures that emit a global error before rejecting. Excludes Electron, real feeds/installers, macOS native staging, and shutdown or session-deferred install behavior.

**Paths:** `src/main/updater.ts`, `src/main/updater-electron.ts`, `tests/formal-updater-phases.test.ts`.

**Bounds:** 64 generated cases, up to 24 steps each, plus four fixed examples. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-updater-phases.test.ts`.

**Broken-variant proof (2026-12-01 Pacific / 2026-12-02 UTC):** Pre-fix production code failed on `check → available → timeout → check → download-error` (seed `20261201`, shrink path `1:2:0`): the stale download published `error` during the newer check. A named replay against pinned `origin/develop` likewise published `error` instead of the newer check's `up-to-date` result. The replay and unchanged property both passed on the production fix.

**Synced at:** `ecbd1d6ce9804f688b3224ae772c27643ef0ef1b` (production revision tested; global errors are diagnostic only).
