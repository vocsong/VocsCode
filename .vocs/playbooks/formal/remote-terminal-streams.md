# Remote terminal streams

**Property:** For each watcher, the watch answer precedes any reset, each reset waits for ACKs of the previous snapshot and all sent output, and data above the snapshot floor reconstructs the source output without gaps or duplicates once the watcher catches up.

**Tool:** fast-check model-based property test in `tests/formal-remote-terminal-streams.test.ts`.

**Covers:** `RemoteTerminalStreams.watch`, `ack` (including one-chunk partial output ACKs), output enqueue and release, and unwatch of viewer `b` after its watch answer. A fake source captures snapshots at a known sequence and resolves them on command; fake timers and an ordered send boundary let two viewers advance independently. The client model checks snapshot contents and ACK ordering against the wire, a valid output prefix after each step, and exact equality after an ACK-and-flush drain. The generator covers slow-viewer resync and allows desktop clear notifications (`reset(false)`) and output during initial and replacement snapshots. The fake output stays append-only: it doesn't model the effect of clears on screen contents, terminal closure, resizes, scrollback trimming, failed or oversize sends, or the real PTY, browser, or relay. It also leaves out re-watching an active viewer, unwatch before the watch answer, unwatch of viewer `a`, and `dropClient` or `dropAll` as generated steps (`dropAll` is teardown only).

**Paths:** `src/main/remote/terminal-streams.ts`, `src/shared/remote-terminal.ts`, `tests/formal-remote-terminal-streams.test.ts`.

**Bounds:** 256 cases including one fixed two-viewer interleaving; up to 40 generated commands plus up to four drain rounds, one terminal, two viewers, and at most one output flood. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-remote-terminal-streams.test.ts`.

**Broken-variant proof (2026-12-01):** Bypassed the snapshot ACK guard in `maybeResync`. The isolated L3 case exited 1 and shrank to `finish snapshots → flood`: during the drain, acknowledging the flooded data let a reset arrive while the watch snapshot was still unacknowledged (seed `20261201`, path `24:4:5`). In round 1, removing `stream.snapshotting ||` from `maybeResync` exited 1 and shrank to `clear` during the implicit initial watch: the drain delivered a reset before the watch answer (seed `20261201`, path `2:1:0:2`). Zeroing the output ACK balance on any data ACK also exited 1, shrinking to `finish snapshots → flush → ack snapshot a → flood → ack chunk a`: the reset arrived with 262,144 characters still unacknowledged (same seed, path `0:2:15:23`). Each mutation was reverted and the unmodified production code passed.

**Synced at:** `15ae79b71c76bfdcc4f65297a55c3a60b97f02e1` (production revision tested; this change adds tests and registration only).
