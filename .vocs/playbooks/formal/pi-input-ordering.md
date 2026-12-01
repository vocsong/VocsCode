# Pi input ordering

**Property:** Every accepted input reaches Pi as a prompt RPC exactly once, in FIFO order within each mode and with pending steers ahead of follow-ups; each published `queued` count equals the number of inputs Pi has not yet acknowledged.

**Tool:** fast-check model-based property test in `tests/formal-pi-input-ordering.test.ts`.

**Covers:** The real `PiAdapter.send`, settled-turn handling, dispatch, and normalized queue reports with scripted prompt, abort, and stats replies. The model tracks acceptance and prompt acknowledgements independently and observes every queue publication, not just the final value at each step. This is not global FIFO: urgent steers take priority, and arrival at the RPC boundary does not remove an input from the count until Pi replies. It does not cover startup, external/runtime-originated prompts, transport errors, or the live CLI or SDK protocol.

**Paths:** `src/main/harness/pi.ts`, `tests/formal-pi-input-ordering.test.ts`.

**Bounds:** 64 cases per facet, including a fixed steer/cancellation interleaving, up to 24 generated steps plus bounded drain; also one deterministic queue handoff example. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-pi-input-ordering.test.ts`.

**Broken-variant proof (2026-12-01):** Pre-fix production code shrank to `queue → queue → drain`: the first drain reported `queued: 0` with one unacknowledged follow-up (seed `20261201`, path `0:4:6:7`). The deterministic example saw `[0, 1]` with the second reply gated. Both the property and the example passed after removing the publication during handoff.

**Synced at:** `4649a117cb67d2647544819ce89a2b0c7943601e` (the fix's pinned parent on `develop`, before the branch's test commits).
