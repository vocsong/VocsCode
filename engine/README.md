# Vocs Engine workspace

- `core`: dependency-free Session reducer and replayable state snapshots.
- `protocol`: typed client and worker v1 JSON codecs and golden wire fixtures.
- `store`, `transport`: skeletons for persistence and local messaging.
- `runner`: worker supervision over stdio, plus the offline `vocs-fixture-worker`.
- `cli`: `vocs-engine` skeleton; only `--version` is implemented.

From the repo root, run `node scripts/engine-check.mjs static` for formatting and Clippy, and `node scripts/engine-check.mjs test` for the Rust tests. Install Rust through rustup; `rust-toolchain.toml` selects the workspace toolchain.

## Runner

Process supervision is **not a sandbox**. Use trusted workers. The runner assigns a suspended Windows worker to a kill-on-close Job Object before resuming it. On Linux it starts the worker in a new process group; workers and their descendants must stay in that group, and the runner must be the sole owner of child reaping. Other targets report containment unavailable. Use absolute program and working-directory paths and provide the complete environment explicitly; nothing is inherited. The recorded PID and OS start time are evidence, not authority to act on a saved PID.

`Limits::default()` allows 10 seconds for `ready`, 3 seconds for a turn outcome after requesting stop, 2 seconds for exit after requesting stdin closure, and 2 seconds to observe termination after escalation. The stderr tail retains 16 KiB. The outbound queue holds 8 commands plus a reserved stop slot; stdout buffers up to 32 messages. Each protocol line is limited to 4 MiB including LF. Output overflow or invalid framing ends the observation stream with a distinct diagnostic. If a write is already blocked, stdin closure waits for it; supervision can still escalate on time.

Keep the worker handle with the engine, not a client connection. Stop reports the request, observed turn outcome, leader exit status and tree proof separately. On Linux the runner may signal the group even after the leader has exited, before reaping it, so it cannot signal a reused PGID. A group that remains visible (including one with unreaped orphans) is not proven gone.
