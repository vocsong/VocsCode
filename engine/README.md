# Vocs Engine workspace

- `core`: dependency-free Session reducer and replayable state snapshots.
- `protocol`: typed client and worker v1 JSON codecs and golden wire fixtures.
- `store`: transactional SQLite persistence for one engine profile.
- `transport`, `runner`: skeletons for local messaging and worker supervision.
- `cli`: `vocs-engine` skeleton; only `--version` is implemented.

From the repo root, run `node scripts/engine-check.mjs static` for formatting and Clippy, and `node scripts/engine-check.mjs test` for the Rust tests. Install Rust through rustup; `rust-toolchain.toml` selects the workspace toolchain.

## Store

Use a private local database per engine profile, with one engine writer. Never open it for writing from another program. Stop the engine cleanly, then copy the database file for backup. If the engine crashed, let it recover and shut down cleanly before copying. The backup contains private grants and Session data; do not share it. For export, use authorized snapshots and event pages and redact sensitive material before sharing.

The store commits before returning dispatch effects. On reopen it fences every in-flight attempt to `Unknown` and never redispatches it. This slice does not reattach to a surviving worker. After `WriteUncertain`, close and reopen before checking the saved receipt with the same intent; don't assume the write failed. Operations and events are not pruned in this slice.

The engine supplies canonical workspace identities, validated canonical requests, opaque IDs and grant tokens. Creation grants allow creating a Bot Session or a Job Session for one workspace; they do not authorize access to existing Sessions. Creation installs an explicit Session grant for the creator. Revoke that Session grant separately to remove access. Event pages hold at most 256 events and are sized for the encoded v1 reply, including its correlation ID. A single observation too large for that reply is kept and reported as `EventDoesNotFit`, not skipped.
