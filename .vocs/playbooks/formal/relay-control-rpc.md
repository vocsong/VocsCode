# Relay control RPC

**Property:** Every forwarded control request settles exactly once by a matching reply on the socket that carried it, timeout, socket close, or supersession; a reply never settles a different request or one sent on a different socket, and neither pending-request cap is exceeded.

**Tool:** fast-check model-based property test in `tests/formal-relay-control-rpc.test.ts`.

**Covers:** Real `ControlHostBridge.call`, `response`, `opened` and `closed` with a fake socket registry, `memStore` and fake timers. An independent model checks forwarded frames and observed promise outcomes after each step, including same-host socket replacement with pending calls, late replies for old IDs on both sockets, duplicate replies, close during reply lookup, capacity reuse and a final timeout drain. The `pending.socket !== ws` guard in `response()` is defense in depth: `opened()` synchronously calls `closed(previous)` to settle all pending calls on the superseded socket before a reply can arrive on the replacement. Removing the guard alone (M1) therefore has no observable effect. M4 is the indirect replacement proof: it checks that the model catches replacement without supersession settlement, not that it detects removal of the guard itself. The check observes caller-visible settlement, not repeated internal attempts to resolve the same promise. It does not cover auth or HTTP routing, revocation, malformed frames, caller abort, principal expiry, send failures, discovery fan-out or Durable Object hibernation and restart.

**Paths:** `relay/src/control-host.ts`, `tests/formal-relay-control-rpc.test.ts`.

**Bounds:** 96 cases including two fixed examples (burst/reply/close/timeout and replacement/late replies); up to 24 generated steps and 33 call attempts per step, with two hosts, up to 26 socket instances, five controllers, and caps of eight per controller and 32 total. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-control-rpc.test.ts`.

**Broken-variant proof (2026-12-02):** Each variant ran separately in a scratch copy with the CI seed. Unchanged production passed. M4 replaces M1 as the replacement proof; M1 is retained as a coverage limitation, not a caught variant.

- **M1 (survived, exit 0):** Removing only `pending.socket !== ws` produced no counterexample. `opened()` synchronously removes the superseded socket's pending entries, so a late reply on the replacement finds no pending request. The separate current-socket guard still rejects replies from a stale socket.
- **M2 (caught, exit 1):** Changing the global cap comparison from `>=` to `>` shrank to one 33-call burst spread across controllers: 33 frames instead of 32.
- **M3 (caught, exit 1):** Making `closed()` a no-op shrank to a same-controller burst followed by close during reply lookup: a pending call remained unsettled instead of receiving `unavailable`.
- **M4 (caught, exit 1):** Skipping `closed(previous)` only during supersession shrank to one call followed by same-host replacement: the old call remained unsettled instead of receiving `unavailable`.

**Synced at:** `b93071b87e4bc1a3322c9471fb9620bc73a5265e` (`origin/develop`; identical `relay/src/control-host.ts` to the tested branch).
