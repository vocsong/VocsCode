# Pi input ordering

**Property:** Every accepted input reaches Pi as a prompt RPC exactly once, in FIFO order within each mode and with pending steers ahead of follow-ups; each published `queued` count equals the number of inputs Pi has not yet acknowledged.

**Tool:** fast-check model-based property test in `tests/formal-pi-input-ordering.test.ts`.

**Covers:** The real `PiAdapter.send`, settled-turn handling, dispatch, and normalized queue reports with scripted prompt, abort, and stats replies. The model tracks acceptance and prompt acknowledgements independently and observes every queue publication, not just the final value at each step. This is not global FIFO: urgent steers take priority, and arrival at the RPC boundary does not remove an input from the count until Pi replies. A deterministic error case also checks that losing extension capabilities mid-turn clears the count for a rejected follow-up and emits an error. The check does not cover startup, external/runtime-originated prompts, transport errors, or the live CLI or SDK protocol.

**Paths:** `src/main/harness/pi.ts`, `tests/formal-pi-input-ordering.test.ts`.

**Bounds:** 64 cases per facet, including a fixed steer/cancellation interleaving, up to 24 generated steps plus bounded drain; also two deterministic examples covering a queue handoff and a rejected follow-up. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-pi-input-ordering.test.ts`.

**Broken-variant proof (2026-12-02):** The pre-fix property shrank to `queue → queue → drain`: the first drain reported `queued: 0` with one unacknowledged follow-up (seed `20261201`, path `0:4:6:7`). The deterministic handoff test replay failed on `8fa57e6572d51bc9fb00235069ae417b6c46d3eb` (published `[0, 1]` before the second acknowledgement) and passed on `d2197698e87dfa7130356cb8ce661644bf22ebf0`. Separately, deleting the count update from the queued-input rejection handler left `queued` at `1` instead of `0`; restoring it passed the rejection example.

**Synced at:** `d2197698e87dfa7130356cb8ce661644bf22ebf0` (production revision tested; keeps a follow-up counted through dispatch and clears the count if dispatch is rejected).
