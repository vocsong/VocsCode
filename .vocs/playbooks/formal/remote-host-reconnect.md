# Remote host reconnect

**Property:** At most one relay socket is open or opening at a time, disable or shutdown fences off earlier connection attempts, and a relay REST 401 is retried exactly once with a fresh access token.

**Tool:** fast-check model-based property tests in `tests/formal-remote-host-reconnect.test.ts`, with a deterministic shutdown regression.

**Covers:** Real `RemoteHost` enable, disable, close, and reconnect logic with deferred secret-store reads, fake timers, and socket lifecycle events; real `RelayClient` single-flight token refresh and REST retry with mocked fetch. The socket model uses user intent and socket construction counts, not the host's generation. This does not model pairing/sign-in timelines, simultaneous enable calls, enrolled socket authentication, or a deployed relay.

**Paths:** `src/main/remote/host.ts`, `src/main/remote/host-pairing.ts`, `src/main/remote/relay-client.ts`, `tests/formal-remote-host-reconnect.test.ts`.

**Bounds:** 64 cases per property, including a fixed example per property, up to 24 steps and 2–5 concurrent initial token callers. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-remote-host-reconnect.test.ts`.

**Broken-variant proof (2026-12-01 finding, rechecked 2026-12-02):** The pre-fix production code at `c0f4fb682fd00fdce74950df7064415f8309ff2c` fails the lifecycle property (`seed: 20261201`, shrink path `0:1:0`): `start enable → close → finish enable` constructs one socket instead of zero. The deterministic replay also fails (`connecting` instead of `off`). Both properties and the regression pass with the production fix below.

**Synced at:** `3e08581e9ea05c7b30cb01fec4bbf5a9e51fec0a` (production revision tested; the fix carries the initiating generation through preparation, pairing, and reconnect).
