# Relay control RPC

**Property:** Every forwarded control request settles exactly once by a matching reply on the socket that carried it, timeout, socket close, or supersession; a reply never settles a different request or one sent on a different socket, and neither pending-request cap is exceeded.

**Tool:** fast-check model-based property test in `tests/formal-relay-control-rpc.test.ts`.

**Covers:** Real `ControlHostBridge.call`, `response`, `opened` and `closed` with a fake socket registry, `memStore` and fake timers. The model checks forwarded frames and caller-visible settlements after each step. With calls pending on both hosts, a reply naming a live request's ID is ignored on the other host's current socket and on the target host's superseded socket; the original socket can still settle the request. The model also covers same-host replacement with pending calls, late and duplicate replies, a reply before the close callback on a no-longer-open socket, close during reply lookup, capacity reuse and a final timeout drain.

Removing `pending.hostId !== hostId` alone is masked by exact socket identity: the reply host ID comes from the delivering socket's fixed host tag. Removing `pending.socket !== ws` alone is masked by the host and current-socket checks: the other host fails the host check, the superseded socket fails the current check, and `opened()` settles the old socket's calls before its replacement becomes current. The test does not forge host tags or bypass `opened()` to isolate those guards. It observes promise settlement, not repeated attempts to resolve the same promise, and does not cover auth or HTTP routing, revocation, malformed frames, caller abort, principal expiry, send failures, discovery fan-out or Durable Object hibernation and restart.

**Paths:** `relay/src/control-host.ts`, `tests/formal-relay-control-rpc.test.ts`.

**Bounds:** 96 cases including three fixed examples (burst/reply/close/timeout, replacement/late replies, and two-host wrong-socket replies plus a queued reply before the close callback); up to 24 generated steps and 33 call attempts per step, with two hosts, up to 26 socket instances, five controllers, and caps of eight per controller and 32 total. CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `npx vitest run tests/formal-relay-control-rpc.test.ts`.

**Broken-variant proof (2026-12-02):** Each variant ran separately in a scratch copy with the CI seed. Unchanged production passed. Historical variants M1–M4 checked admission and replacement:

- **M1 (survived, exit 0):** Removing only `pending.socket !== ws` produced no counterexample. `opened()` synchronously removes the superseded socket's pending entries, so a late reply on the replacement finds no pending request. The separate current-socket guard still rejects replies from a stale socket.
- **M2 (caught, exit 1):** Changing the global cap comparison from `>=` to `>` shrank to one 33-call burst spread across controllers: 33 frames instead of 32.
- **M3 (caught, exit 1):** Making `closed()` a no-op shrank to a same-controller burst followed by close during reply lookup: a pending call remained unsettled instead of receiving `unavailable`.
- **M4 (caught, exit 1):** Skipping `closed(previous)` only during supersession shrank to one call followed by same-host replacement: the old call remained unsettled instead of receiving `unavailable`.

Round 3 (`relay-control-rpc-mutant-r3-<n>.log`) checked reply routing and the close boundary:

1. **Survived (exit 0):** Dropping `pending.hostId !== hostId` alone is masked by the socket check (see Covers).
2. **Caught (exit 1):** Dropping the pre-lookup `this.current(hostId) !== ws` check shrank to one call followed by a queued reply after the socket stopped being open. The post-lookup check settled the call as `unavailable` before the close callback, where the model expected no settlement.
3. **Survived (exit 0):** Dropping `pending.socket !== ws` alone is still masked by host/current checks and synchronous supersession (see Covers).
4. **Caught (exit 1):** Dropping both host and exact-socket checks shrank to one call followed by a reply on the other host's current socket. The wrong socket settled the call successfully.
5. **Caught (exit 1):** Bypassing the early socket/current checks only for a different socket shrank to `replace → call → reply via superseded socket`. The stale reply settled the new call as `unavailable` instead of leaving it pending.
6. **Caught (exit 1):** Removing both current-socket checks shrank to the same queued-reply sequence as variant 2, but settled the call successfully before the close callback.

**Synced at:** `b93071b87e4bc1a3322c9471fb9620bc73a5265e` (`origin/develop`; identical `relay/src/control-host.ts` to the tested branch).
