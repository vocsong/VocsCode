# Remote terminal streams

**Property:** For each watcher, every data frame is above its snapshot floor, at most one snapshot is unacknowledged, and the snapshot plus frames reconstruct the source output without gaps or duplicates once the watcher catches up.

**Tool:** fast-check model-based property test in `tests/formal-remote-terminal-streams.test.ts`.

**Covers:** `RemoteTerminalStreams.watch`, `ack`, output enqueue and release, and unwatch. A fake source captures snapshots at a known sequence and resolves them on command; fake timers and an ordered send boundary let two viewers advance independently. The client model checks snapshot contents and ACK ordering against the wire, and checks for a valid output prefix after each step and exact equality after an ACK-and-flush drain. Includes one slow-viewer resync and output racing initial and replacement snapshots. Uses one append-only terminal; does not model clears, resizes, scrollback trimming, failed or oversize sends, or the real PTY, browser, or relay.

**Paths:** `src/main/remote/terminal-streams.ts`, `tests/formal-remote-terminal-streams.test.ts`.

**Bounds:** 256 cases including one fixed two-viewer interleaving; up to 40 generated commands plus up to four drain rounds, one terminal, two viewers, and at most one output flood. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-remote-terminal-streams.test.ts`.

**Broken-variant proof (2026-12-01):** Bypassed the snapshot ACK guard in `maybeResync`. The isolated L3 case exited 1 and shrank to `finish snapshots → flood`: during the drain, acknowledging the flooded data let a reset arrive while the watch snapshot was still unacknowledged (seed `20261201`, path `24:4:5`). Restored production code and reran the same check successfully.

**Synced at:** `15ae79b71c76bfdcc4f65297a55c3a60b97f02e1` (production revision tested; this change adds tests and registration only).
