# Vocs Engine workspace

- `core`: dependency-free Session reducer and replayable state snapshots.
- `protocol`: typed client and worker v1 JSON codecs and golden wire fixtures.
- `store`, `transport`: skeletons for persistence and local messaging.
- `runner`: worker supervision over stdio, plus the offline `vocs-fixture-worker`.
- `cli`: `vocs-engine` skeleton; only `--version` is implemented.

From the repo root, run `node scripts/engine-check.mjs static` for formatting and Clippy, and `node scripts/engine-check.mjs test` for the Rust tests. Install Rust through rustup; `rust-toolchain.toml` selects the workspace toolchain.

## Runner

Process supervision is **not a sandbox**. Use trusted workers. Windows runs the suspended worker in a kill-on-close Job Object; Linux uses a new process group. Linux descendants must stay in the group, and the runner must be the sole owner of child reaping. The integration suite and CI build target Windows and Linux. Other targets select a fallback that refuses to dispatch a worker; they are not covered by runtime tests or the CI build matrix. Use absolute program and working-directory paths and a complete explicit environment. The recorded PID and OS start time are evidence, not authority to act on a saved PID.

`Limits::default()` allows 10 seconds for `ready`, 3 seconds for a turn outcome after requesting stop, 2 seconds for exit after requesting stdin closure, and 2 seconds to observe termination after escalation. The stderr tail retains 16 KiB. The outbound queue holds 8 commands plus a reserved stop slot. When the 32-message inbound queue fills, reading pauses and the stdout pipe applies backpressure. Each line is limited to 4 MiB including LF. An oversized or invalid line ends typed delivery with a distinct diagnostic.

Keep the worker handle with the engine, not a client connection. Supply the stop-request timestamp from the engine clock; use `observe_exit` for a spontaneous exit. Stop reports the observed outcome, leader status and tree proof separately, without dropping containment. On Linux, any group signal is sent before reaping the leader. An empty tree alone is insufficient: the runner must also observe stdout EOF and all pipe threads ending. On an `Unproven` return, the runner cancels nonblocking pipe polling, drops the inbound receiver to wake any blocked sender, and joins the I/O threads; cancellation does not count as EOF.

`vocs-fixture-worker` accepts named fault scenarios or a JSON argument with a `turns` list. Each turn supplies `events` (normalized SessionEvents) and optionally a `decision` (`allow_once` or `deny`) to request an approval and check the reply.
