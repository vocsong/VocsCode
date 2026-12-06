# Vocs Engine foundation

This Cargo workspace starts the opt-in headless Session runtime. It is intentionally
independent of Electron and the desktop profile. This first slice covers the
transport-independent state model only; it is not an executable engine or a user-facing CLI.

## Implemented in this slice

- One Session primitive with Bot and Job kinds. No Bot memory or repository tooling.
- Controller generations fence stale writes; view, control and approve remain distinct.
- Scoped in-memory receipts distinguish exact retry from a fresh admission.
- Sequenced Session events, pending approval decisions, stop vs observed completion,
  and an unknown-state recovery fence that never produces a new dispatch.
- No new third-party dependency; no inference, provider login, host change or VM.

The reducer receives already-authenticated client capabilities and verified worker
observations from trusted callers. Calling the library directly is not an authenticated
API. The vectors are deliberately an in-memory proof, not a durable store.
Later slices must implement transactional persistence, retention and restart restoration
before claiming durable receipts. They must also add transport, workspace policy,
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
