# Vocs Engine foundation

This Cargo workspace starts the opt-in headless Session runtime. It is intentionally
independent of Electron and the desktop profile. This workspace covers the transport-independent state model and its local
recovery proof; it is not an executable engine or a user-facing CLI.

## Implemented in this slice

- One Session primitive with Bot and Job kinds. No Bot memory or repository tooling.
- Controller generations fence stale writes; view, control and approve remain distinct.
- Scoped in-memory receipts distinguish exact retry from a fresh admission.
- Sequenced Session events, pending approval decisions, stop vs observed completion,
  and an unknown-state recovery fence that never produces a new dispatch.
- SQLite is bundled through a locked Rust binding; no inference, provider login, host change or VM.

The reducer receives already-authenticated client capabilities and verified worker
observations from trusted callers. Calling the library directly is not an authenticated
API. The reducer alone is in-memory; the optional local journal persists its accepted
transitions and receipts. Later slices must add transport, workspace policy,
process supervision and the Pi adapter lifecycle fixture.

## Verify

    cargo fmt --manifest-path engine/Cargo.toml --all -- --check
    cargo test --locked --manifest-path engine/Cargo.toml
    cargo clippy --locked --manifest-path engine/Cargo.toml --all-targets -- -D warnings

Existing desktop code is out of scope. Use the existing local control contract and
Pi background parity tests as baselines, not as evidence for the standalone engine.
After the reducer/store/transport seam, prove the offline Pi run using a packaged
CLI on Windows and Linux. Live Claude Code and Antigravity subscription checks
are a separate, explicit owner-operated gate, Windows first.

## Local recovery proof

The core uses a versioned SQLite database for a single pilot Session. The engine
holds exclusive ownership of a private, local database. An admission and its
replay inputs are committed in one transaction before returning the receipt. On
reopen, the engine restores event and receipt history and fences any nonterminal
attempt as unknown. A dead approval stays visible but is not actionable. Unknown
schemas, unrelated databases, and files from the unpublished text-journal draft
are rejected; there is no format autocreation over existing data or auto-migration.

Rust 1.89 or newer and a C compiler are needed to build bundled SQLite; there is
no system SQLite installation needed at runtime. The caller must validate an
owner-only local profile directory and prevent third-party writes or replacement. This is not a sandbox or a defense against a
hostile app running as the owner. The journal does not reconnect or dispatch a
real worker. Tests cover process exit without local destructors, same-intent
receipt recovery, approval fencing, exclusive writer, rolled-back admissions and foreign database refusal.
Power-loss qualification, profile/directory bootstrap, multi-session storage,
retention and transport are still separate work.
