# Relay control RPC

**Property:** Every forwarded control request settles exactly once by its matching reply, timeout or socket close; a reply never settles a different request, and neither pending-request cap is exceeded.

**Tool:** fast-check model-based property test in `tests/formal-relay-control-rpc.test.ts`.

**Covers:** Real `ControlHostBridge.call`, `response`, `opened` and `closed` with a fake socket registry, `memStore` and fake timers. An independent model checks forwarded frames and observed promise outcomes after each step, including late and duplicate replies, close during reply lookup, capacity reuse and a final timeout drain. This checks caller-visible settlement, not repeated internal attempts to resolve the same promise. It does not cover auth or HTTP routing, malformed frames, caller abort, principal expiry, host replacement or Durable Object restart.

**Paths:** `relay/src/control-host.ts`, `tests/formal-relay-control-rpc.test.ts`.

**Bounds:** 96 cases including one fixed burst/reply/close/timeout interleaving; up to 24 generated steps and 33 call attempts per step, with two sockets, five controllers, and caps of eight per controller and 32 total. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-control-rpc.test.ts`.

**Broken-variant proof (2026-12-01):** Raised the production timeout from 5,000 to 5,001 ms. The check exited 1 and shrank to one forwarded call with no reply: it was still unsettled after the 5,000 ms final drain. The mutant was reverted and the same seeded check passed.

**Synced at:** `c0f4fb682fd00fdce74950df7064415f8309ff2c` (`origin/develop` at the base; `CI=1 npx vitest run tests/formal-relay-control-rpc.test.ts` passed).
