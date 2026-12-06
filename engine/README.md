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

The engine supplies canonical workspace identities, validated canonical requests, opaque IDs and grant tokens. Creating a Bot Session or a Job Session for a specific workspace requires view and control on the corresponding creation grant. Creation grants never grant access to existing Sessions; a successor also requires view and control on its predecessor. The creator receives a separate Session grant with the creation grant’s view, control and approve permissions. Revoke the Session grant separately to remove that access.

Event pages hold at most 256 events and accept correlation IDs of 1–200 characters. A client event must fit the encoded v1 reply even with the largest escaped correlation ID. A single oversized worker observation is kept and reported as `EventDoesNotFit`, not skipped. `open` rejects configurations above 65,536 turns per Session or 4 MiB of raw turn input; the encoded reply limit still applies.
