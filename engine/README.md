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
- No new third-party dependency; no inference, provider login, host change or VM.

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

The core now includes an opt-in, bounded append journal for a single pilot
Session. It uses an exclusively locked, caller-owned local file and synchronizes
admissions before returning a new receipt. Reopen restores event and receipt
history, then fences a nonterminal attempt as unknown. A dead approval remains
in history but is not actionable. Corrupt or partial state is refused and left
untouched. This backend is local and dependency-free; SQLite is a possible later
backend, not required for the first recovery proof.

Rust 1.89 is required for cross-platform standard-library file locks. The caller
must supply a private, regular local file, opened read/write, and prevent
third-party writes or replacement. This is not a sandbox or a defense against a
hostile app running as the owner. The journal does not reconnect or dispatch a
real worker. Tests cover process exit without local destructors, same-intent
receipt recovery, approval fencing, exclusive writer and damaged-file refusal.
Power-loss qualification, profile/directory bootstrap, multi-session storage,
retention and transport are still separate work.
