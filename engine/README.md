# Vocs Engine workspace

- `core`: dependency-free Session reducer and replayable state snapshots.
- `protocol`: typed client and worker v1 JSON codecs and golden wire fixtures.
- `transport`: local request/reply interface and private file mailbox.
- `store`, `runner`: skeletons for persistence and worker supervision.
- `cli`: `vocs-engine` skeleton; only `--version` is implemented.

From the repo root, run `node scripts/engine-check.mjs static` for formatting and Clippy, and `node scripts/engine-check.mjs test` for the Rust tests. Install Rust through rustup; `rust-toolchain.toml` selects the workspace toolchain.

## Transport

The local file mailbox uses an owner-only state directory, with a 4 MiB frame limit, up to 64 pending requests, and a 60-second age limit for uncollected replies. The engine must service the mailbox regularly to prune those replies. Clients poll for Session events with a cursor. The client grant is the only credential allowed in a frame; never put provider secrets in the mailbox or log frames or grants.

The mailbox is for trusted apps running under one OS account. Other apps running as that same user can still see or change owner files. Use no secrets in fixture runs; unattended use requires a separately qualified isolation boundary.

The state directory itself must be private to its owner; Windows also permits SYSTEM and Administrators. On Windows, another account can redirect the path only if it can both move a component out of the way and create a replacement in its parent. On Linux, a parent writable by others must have the sticky bit, and the next component must belong to the current user or root. Someone who can delete an ancestor but cannot replace it can deny service, but cannot redirect the path or read the state.

The transport passes the original request JSON to the engine for protocol decoding. If the mailbox itself rejects a frame, it sends `INVALID_REQUEST` without a request ID. An incompatible protocol version or operation is for the engine to answer, not the transport.

The reference implementation supports fixed NTFS/ReFS volumes on Windows and fixed ext-family/XFS volumes on Linux when the backing devices can be verified. Unqualified local filesystems are reported separately from network, removable, and FUSE volumes. The mailbox flushes each staged file before renaming it without replacement. A timeout or crash is not cancellation, and the mailbox does not guarantee exactly-once execution; retry mutating requests through the engine's intent and receipt contract.
