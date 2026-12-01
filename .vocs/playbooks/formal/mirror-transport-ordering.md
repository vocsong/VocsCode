# Mirror transport ordering

**Property:** The offline transcript mirror retains the newest session publication after requests settle, while a requested clear drains in-flight writes, blocks new writes until confirmed, and is retried on failure.

**Tool:** fast-check model-based property test in `tests/formal-mirror-transport-ordering.test.ts`.

**Covers:** `RemoteMirrorTransport.put` and `clear` and the retry timer. The test uses a stand-in for `RemoteMirror.publish`'s publication fence; it does not load the real caller. The fake relay applies each write on completion, like the relay's unconditional overwrite; the model independently tracks publication order and clear acknowledgments. The final drain assumes the relay recovers; a PUT refused because its clear attempt failed is not counted as a successful publication. The model covers one session path, not upload preparation, index pruning, cross-path concurrency, or a network failure followed by late delivery.

**Paths:** `src/main/remote/mirror-transport.ts`, `tests/formal-mirror-transport-ordering.test.ts`.

**Bounds:** 64 generated cases with up to 24 steps, a fixed clear-retry example, and a bounded fair drain. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-mirror-transport-ordering.test.ts`.

**Broken-variant proof (2026-12-01):** The pre-fix desktop code failed with `publish → publish → complete newest` (seed `20261201`, shrink path `5:2`): draining the oldest PUT left `snapshot-0` instead of `snapshot-1` (`mirror-transport-ordering-finding.log`). The unchanged property passed with the desktop fix (`mirror-transport-ordering-pass.log`). The independent replay (`mirror-transport-ordering-V-replay.log`) confirmed that the deterministic test failed on develop base `4649a117` (`draft` instead of `final transcript`) and passed on fix `5a371435`.

**Synced at:** `1c8f890a` (production revision tested: the fix rebased onto develop `8fa57e65`, with `src/main/remote/mirror-transport.ts` byte-identical to the verified `5a371435`; the review follow-up changes only documentation, check registration, and routing tests).
