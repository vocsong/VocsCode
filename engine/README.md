# Vocs Engine workspace

- `core`: dependency-free Session reducer and replayable state snapshots.
- `protocol`: typed client and worker v1 JSON codecs and golden wire fixtures.
- `store`: transactional SQLite persistence for one engine profile.
- `transport`: local request/reply interface and private file mailbox.
- `runner`: worker supervision over stdio, plus the offline `vocs-fixture-worker`.
- `cli`: `vocs-engine` skeleton; only `--version` is implemented.

From the repo root, run `node scripts/engine-check.mjs static` for formatting and Clippy, and `node scripts/engine-check.mjs test` for the Rust tests. Install Rust through rustup; `rust-toolchain.toml` selects the workspace toolchain.

## Store

Use a private local database per engine profile, with one engine writer. Never open it for writing from another program. Stop the engine cleanly, then copy the database file for backup. If the engine crashed, let it recover and shut down cleanly before copying. The backup contains private grants and Session data; do not share it. For export, use authorized snapshots and event pages and redact sensitive material before sharing.

The store commits before returning dispatch effects. On reopen it fences every in-flight attempt to `Unknown` and never redispatches it. This slice does not reattach to a surviving worker. After `WriteUncertain`, close and reopen before checking the saved receipt with the same intent; don't assume the write failed. Operations and events are not pruned in this slice.

Commit `writer.started` before calling the runner: it means the engine is about to start, or has started, this Session's worker. Then record the attempt as starting. A live writer may serve later turns of the same Session, but holds its workspace against other Sessions even after a terminal turn. Losing the worker channel fences the attempt and makes its live writer unproven in the same event. Fence the current in-flight attempt before recording its writer's stop. Writers are numbered per Session; a report about a replaced or cleared writer is recorded as `writer.report_ignored` without changing the fence. Recovery marks any remaining live writer unproven; confirm termination before starting another worker or handing off the workspace. If reconciliation only clears the writer fence, `writer.reconciled` records the owner's reason without changing the attempt outcome.

Doctor `detail` sanitisation is the producer's responsibility and is tested with the engine checks in S2b and the provider checks in S3d.

The store keeps the last native reference as private per-Session adapter state, not a client-visible fact. Its JSON object is capped at half the worker line limit to leave room for the rest of `start`; the runner still validates the assembled line.

The engine supplies canonical workspace identities, validated canonical requests, opaque IDs and grant tokens. Creating a Bot Session or a Job Session for a specific workspace requires view and control on the corresponding creation grant. Creation grants never grant access to existing Sessions; a successor also requires view and control on its predecessor. The creator receives a separate Session grant with the creation grant’s view, control and approve permissions. Revoke the Session grant separately to remove that access.

Event pages hold at most 256 events and accept correlation IDs of 1–200 characters. A client event must fit the encoded v1 reply even with the largest escaped correlation ID. A single oversized worker observation is kept and reported as `EventDoesNotFit`, not skipped. `open` rejects configurations above 65,536 turns per Session or 4 MiB of raw turn input; the encoded reply limit still applies.

## Runner

Process supervision is **not a sandbox**. Use trusted workers. Windows runs the suspended worker in a kill-on-close Job Object; Linux uses a new process group. Linux descendants must stay in the group, and the runner must be the sole owner of child reaping. The integration suite and CI build target Windows and Linux. Other targets select a fallback that refuses to dispatch a worker; they are not covered by runtime tests or the CI build matrix. Use absolute program and working-directory paths and a complete explicit environment. The recorded PID and OS start time are evidence, not authority to act on a saved PID.

`Limits::default()` allows 10 seconds for `ready`, 3 seconds for a turn outcome after requesting stop, 2 seconds for exit after requesting stdin closure, and 2 seconds to observe termination after escalation. The stderr tail retains 16 KiB. The outbound queue holds 8 commands plus a reserved stop slot. When the 32-message inbound queue fills, reading pauses and the stdout pipe applies backpressure. Each line is limited to 4 MiB including LF. An oversized or invalid line ends typed delivery with a distinct diagnostic.

Keep the worker handle with the engine, not a client connection. Supply the stop-request timestamp from the engine clock; use `observe_exit` for a spontaneous exit. Stop reports the observed outcome, leader status and tree proof separately, without dropping containment. On Linux, any group signal is sent before reaping the leader. An empty tree alone is insufficient: the runner must also observe stdout EOF and all pipe threads ending. On an `Unproven` return, the runner cancels nonblocking pipe polling, drops the inbound receiver to wake any blocked sender, and joins the I/O threads; cancellation does not count as EOF.

`vocs-fixture-worker` accepts named fault scenarios or a JSON argument with a `turns` list. Each turn supplies `events` (normalized SessionEvents) and optionally a `decision` (`allow_once` or `deny`) to request an approval and check the reply.

## Transport

The local file mailbox uses an owner-only state directory, with a 4 MiB frame limit, up to 64 pending requests, and a 60-second age limit for uncollected replies. The engine must service the mailbox regularly to prune those replies. Clients poll for Session events with a cursor. The client grant is the only credential allowed in a frame; never put provider secrets in the mailbox or log frames or grants.

The mailbox is for trusted apps running under one OS account. Other apps running as that same user can still see or change owner files. Use no secrets in fixture runs; unattended use requires a separately qualified isolation boundary.

The state directory itself must be private to its owner; Windows also permits SYSTEM and Administrators. On Windows, another account can redirect the path only if it can both move a component out of the way and create a replacement in its parent. On Linux, a parent writable by others must have the sticky bit, and the next component must belong to the current user or root. Someone who can delete an ancestor but cannot replace it can deny service, but cannot redirect the path or read the state.

The transport passes the original request JSON to the engine for protocol decoding. If the mailbox itself rejects a frame, it sends `INVALID_REQUEST` without a request ID. An incompatible protocol version or operation is for the engine to answer, not the transport.

The reference implementation supports fixed NTFS/ReFS volumes on Windows and fixed ext-family/XFS volumes on Linux when the backing devices can be verified. Unqualified local filesystems are reported separately from network, removable, and FUSE volumes. The mailbox flushes each staged file before renaming it without replacement. A timeout or crash is not cancellation, and the mailbox does not guarantee exactly-once execution; retry mutating requests through the engine's intent and receipt contract.
