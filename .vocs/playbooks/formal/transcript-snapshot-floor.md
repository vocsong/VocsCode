# Transcript snapshot floor

**Property:** Applying a live transcript snapshot followed by only the events above its sequence floor yields the same transcript as replaying every event from the start, without lost, duplicated, or reordered items.

**Tool:** fast-check model-based property test in `tests/formal-transcript-snapshot-floor.test.ts`.

**Covers:** `SessionManager.transcriptSnapshot`, the real `SessionStore`, and the renderer's paged transcript load, buffered replay, and floor filtering. A scripted harness interleaves assistant upserts and deltas, persisted info notes, and snapshot requests, captures, and deliveries over a simulated JSON transport. The model tracks first appearance and content independently. A deterministic example also checks live ordering after the first checkpoint and final upsert. The check does not drive the remote transport, runtime replacement, or durable reload after a full restart: a reply can still appear after a note persisted before the reply's first checkpoint once the in-memory order is gone.

**Paths:** `src/main/session-manager.ts`, `src/main/session-types.ts`, `src/main/session-stream.ts`, `src/main/store.ts`, `src/renderer/src/store/sessions-slice.ts`, `tests/formal-transcript-snapshot-floor.test.ts`.

**Bounds:** 64 cases, up to 24 commands each, with a fixed example that includes deltas before capture and after capture and delivery. The generated cases do not cross the checkpoint interval. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-transcript-snapshot-floor.test.ts`.

**Broken-variant proof (2026-12-02):** Before the fix, the CI-seeded property failed on `open A → note → request`: the loaded transcript placed the note before A, unlike full replay. The same property passed after the fix. Pinned regression replay also confirmed that the deterministic example failed at the pre-checkpoint snapshot on `8fa57e6572d51bc9fb00235069ae417b6c46d3eb` and passed on the production fix.

**Synced at:** `c8597f2722352399cd9b85be316bd8a4b55a3064` (production revision tested; snapshots retain first-upsert order in memory while preserving the earlier disk history).
