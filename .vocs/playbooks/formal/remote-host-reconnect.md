# Remote host reconnect

**Property:** Only the current user-authorized start may own a relay socket: at most one socket is open or opening at a time, and neither disable nor shutdown permits another socket until a new start.

**Tool:** fast-check model-based property test in `tests/formal-remote-host-reconnect.test.ts`, with deterministic cancellation regressions.

**Covers:** Real `RemoteHost` and `HostPairingController` through enable, browser sign-in enrollment, approved `pair.result` enrollment, reconnect, disable and shutdown. The model uses user intent and observed socket lifetimes, not production generation counters. It defers secret-store reads and enrollment writes, uses fake timers and relay REST/WebSocket fixtures, and runs real credential sealing and token signing. It does not model simultaneous starts, socket failures during a blocked enrollment write, token-service faults, or a deployed relay.

**Paths:** `src/main/remote/host.ts`, `src/main/remote/host-pairing.ts`, `tests/formal-remote-host-reconnect.test.ts`.

**Bounds:** 64 cases including fixed shutdown, sign-in and pairing examples, up to 24 steps per case. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-remote-host-reconnect.test.ts`.

**Broken-variant proof (2026-12-01 finding, rechecked 2026-12-02):** The original pre-fix property failed on `start enable → close → finish enable` (one socket instead of zero; `remote-host-reconnect-finding.log`). The deterministic replay against rebased base `6dc746e3` also failed (`connecting` instead of `off`). Restoring the pre-fix `signIn` continuation in isolation failed on `start sign-in → disable → finish start` (status `connecting` instead of `off`, and the regression observed a browser launch; `remote-host-reconnect-mutant-2.log`). Bypassing the post-write cancellation guards separately for sign-in and `pair.result` constructed a socket after disable (`remote-host-reconnect-R1-sign-in-enroll-mutant.log`, `remote-host-reconnect-R1-pairing-mutant.log`). The unmutated check passes.

**Synced at:** `91aff3ae0138a2a5d755a8d359eb6ca23e56bac0` (production revision tested; completed credential writes still get audited when the connection continuation is canceled).
