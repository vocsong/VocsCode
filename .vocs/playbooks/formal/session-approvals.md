# Session approvals

**Property:** Every approval settles once, only an explicit Allow can grant it, and the session is `awaiting` exactly while it has unsettled approvals.

**Tool:** fast-check model-based property test in `tests/formal-session-approvals.test.ts`.

**Covers:** The real `SessionManager` and `SessionStore` with a scripted Pi adapter. An independent model checks promise outcomes, resolution events, and status after single and concurrent requests, user responses (including duplicates and unknown IDs), Stop, Interrupt, Steer, and Queue. The check does not model vendor protocols, actual tool execution, or overlapping manager calls.

**Paths:** `src/main/session-manager.ts`, `tests/formal-session-approvals.test.ts`.

**Bounds:** 64 cases including one fixed example; up to 24 generated steps per case. CI seed `20261201`; local runs use fast-check's default random seed. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-session-approvals.test.ts`.

**Broken-variant proof (2026-12-01):** On the pre-fix code, the property shrank to `request → interrupt`: the request was denied but the session remained `awaiting`. The unchanged property passed on production fix `87f7a7f14cc70387ef2970f2d4d574adb4e83f48`. Pinned replay of the deterministic example confirmed the same regression and fix.

**Synced at:** `4b07c7356cd78cb0d3b86ab2d51531a743a72488` (production revision tested: the cancelled-approval status fix in `src/main/session-manager.ts`).
