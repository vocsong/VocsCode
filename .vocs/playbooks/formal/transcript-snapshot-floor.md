# Transcript snapshot floor

**Property:** Applying a live transcript snapshot followed by only the events above its sequence floor yields the same transcript as replaying every event from the start, without lost, duplicated, or reordered items.

**Tool:** fast-check model-based property test in `tests/formal-transcript-snapshot-floor.test.ts`.

**Covers:** `SessionManager.transcriptSnapshot`, the real `SessionStore`, and the renderer's paged transcript load, buffered replay, and floor filtering. A scripted harness interleaves streaming and final assistant upserts, deltas, persisted notes and turn summaries, non-fatal errors, and snapshot requests, captures, and deliveries over a simulated JSON transport. The model tracks first appearance and content independently. Deterministic examples check live order across the first checkpoint and final upsert, and compare snapshot and disk order for a non-fatal error card. The check does not drive the remote transport, edit-and-resend, transcript clear, runtime replacement, or durable reload after a full restart: a reply can still appear after a note persisted before the reply's first checkpoint once the in-memory order is gone.

**Paths:** `src/main/session-manager.ts`, `src/main/session-types.ts`, `src/main/session-stream.ts`, `src/main/store.ts`, `src/main/util/fs.ts`, `src/renderer/src/store/sessions-slice.ts`, `tests/formal-transcript-snapshot-floor.test.ts`.

**Bounds:** 64 cases, up to 24 commands each, with fixed examples for deltas and non-fatal errors on both sides of snapshot capture and for deltas after delivery. The generated cases do not cross the checkpoint interval. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-transcript-snapshot-floor.test.ts`.

**Broken-variant proof (2026-12-02):** Before the fix, the CI-seeded property failed on `open A → note → request`: the loaded transcript placed the note before A, unlike full replay. The same property passed after the fix. Pinned regression replay also confirmed that the deterministic example failed at the pre-checkpoint snapshot on `8fa57e6572d51bc9fb00235069ae417b6c46d3eb` and passed on the production fix.

**Round 1 proof (2026-12-02):** On `ec506f8c128a3c90005001dd4d99e06a8e3ebd04`, the deterministic error case returned `[prompt, error, A]` instead of `[prompt, A, error]`. Pinned replay confirmed the same assertion passes on the production fix below (`transcript-snapshot-floor-R1-replay.log`).

**Synced at:** `77090ccf5a733fefb0a7ca033bcdf3def387685a` (production revision tested; error cards use the ordered item upsert path and the original error event still drives the toast).
