# Remote host reconnect

**Property:** Only the current user-authorized start may own a relay socket: at most one socket is open or opening at a time, and neither disable nor shutdown permits another socket until a new start.

**Tool:** fast-check model-based property test in `tests/formal-remote-host-reconnect.test.ts`, with deterministic cancellation regressions.

**Covers:** Real `RemoteHost` and `HostPairingController` through enable, browser sign-in enrollment, approved `pair.result` enrollment, reconnect, disable and shutdown. The model uses user intent and observed socket lifetimes, not production generation counters. It defers secret-store reads and enrollment writes, models the next-tick WebSocket handshake abort (error then close), uses fake timers and relay REST/WebSocket fixtures, and runs real credential sealing and token signing. The generated steps do not interleave socket events with token fetch; a deterministic case holds that fetch while the old socket closes and the reconnect timer fires. Other exclusions: simultaneous starts, socket failures during a blocked enrollment write, token-service faults, and a deployed relay.

**Paths:** `src/main/remote/host.ts`, `src/main/remote/host-pairing.ts`, `tests/formal-remote-host-reconnect.test.ts`.

**Bounds:** 64 cases including fixed shutdown, handshake abort, sign-in and pairing examples, up to 24 steps per case. Separate deterministic tests cover the handshake abort, canceled credential writes and the reconnect timer during token fetch. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-remote-host-reconnect.test.ts`.

**Broken-variant proof (2026-12-01 finding, rechecked 2026-12-02):** The original pre-fix property failed on `start enable → close → finish enable` (one socket instead of zero; `remote-host-reconnect-finding.log`). The deterministic replay against rebased base `6dc746e3` also failed (`connecting` instead of `off`). Restoring the pre-fix `signIn` continuation in isolation failed on `start sign-in → disable → finish start` (status `connecting` instead of `off`, and the regression observed a browser launch; `remote-host-reconnect-mutant-2.log`). Bypassing the post-write cancellation guards separately for sign-in and `pair.result` constructed a socket after disable (`remote-host-reconnect-R1-sign-in-enroll-mutant.log`, `remote-host-reconnect-R1-pairing-mutant.log`). The unmutated check passes.

**Round 2 proof (2026-12-02):** Enable → disable before open → handshake `error` then `close` failed against the pinned develop base `e08bc44f` (`error` instead of `off`), then passed with no reconnect scheduled (`remote-host-reconnect-R2-replay.log`). Canceling enable during its credential write failed on `ee0cea8a` (missing audit entry), then passed with the entry and no connection (`remote-host-reconnect-R2-audit-replay.log`). Removing only the timer's in-flight guard produced three total sockets instead of two (the original and its replacement); the unmutated case still peaks at one open or opening socket (`remote-host-reconnect-R2-token-mutant.log`). The older pairing mutant also removed the pre-existing socket ownership check; it does not demonstrate a failure on develop.

**Synced at:** `6dbd8c6228f5740e4606070ca71313a07d19e3e2` (production revision tested; completed enable writes are now logged and audited even when connection is canceled).
