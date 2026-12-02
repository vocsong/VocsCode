# Hub token rotation

**Property:** Per connection or account, only one refresh is in flight for the current grant, only the newest accepted rotation is held and saved before use, and grants returned by superseded or ended refreshes or sign-ins are revoked rather than kept.

**Tool:** fast-check model-based property test in `tests/formal-hub-token-rotation.test.ts`.

**Covers:** The real Hub broker and loopback request handler, and the real Vocs account broker's kept sign-in and catalog refresh; the model independently tracks grant versions and outstanding requests. Each step checks requests, vault state and write history, upstream access, and revocation attempts. The deterministic replay also checks the Hub disconnects and clears the vault after refusing a rotation. This does not cover native OAuth internals, real networking or keychains, revocation success at the issuer, vault write failures, or every scheduler interleaving.

**Paths:** `src/main/vocs-hub.ts`, `src/main/vocs-account.ts`, `tests/formal-hub-token-rotation.test.ts`.

**Bounds:** 64 cases per property and broker, with one fixed example per property and broker. Up to 24 steps in the general property, and up to 18 extra calls in the terminal-reply property (23 steps including setup and reply). CI seed `20261201`; local runs use fast-check's default random seed. Failures print the seed, shrink path, and counterexample. This is bounded generated testing, not exhaustive proof.

**Recheck:** `CI=1 npx vitest run tests/formal-hub-token-rotation.test.ts`.

**Broken-variant proof (2026-12-01 finding; 2026-12-02 fix verification):** On pre-fix production (`c0f4fb682fd00fdce74950df7064415f8309ff2c`), the Hub terminal-reply property shrank to zero extra calls (`[[]]`, path `0:0`): Connect → finish authorization → expire access → use → rotate without `models:read`. The vault cleared, but revocation of the discarded rotation was not attempted. The named deterministic test failed for that same reason on the pinned base and passed on the fix (`regression-replay.mjs`: `CONFIRMED`); the full formal file passed 5/5 on the fix.

**Synced at:** `c06928b6d01e3863a613a71237e0fc1840e08d4e` (production revision tested; Hub and account scope refusals attempt revocation of both tokens).
