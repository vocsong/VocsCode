# Pi SDK for main chat

Status: approved for implementation · 2026-11-30

Vocs Code main chat currently starts the Pi CLI in RPC mode. It will instead start a separate Vocs Code process that creates a Pi SDK session by default. The SDK will use the same Pi installation and profile as the CLI, so moving a chat to the SDK does not require signing in again.

## Settled decisions

1. **SDK mode** is the default for Pi main chat. **CLI mode** is an explicit compatibility option; no silent fallback or automatic session restart on another mode.
2. Pi owns the **Pi profile**: the credential store, models and settings under Pi's agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`). Users still sign in or out through the Pi CLI. Vocs Code passes the profile location to Pi, not credentials, and does not copy them into its settings, logs or IPC.

Defaults: Keep Pi installed and updated through the existing runtime flow. SDK mode requires a supported installed Pi package and Node runtime. Use the SDK exported by the selected Pi installation, without adding a bundled Pi dependency. Keep the SDK out of Electron's main process. Reuse Pi's exported `runRpcMode()` for the wire protocol and the existing normalized `SessionEvent` adapter. The SDK process constructs the runtime through Pi's SDK API, not `pi --mode rpc` or the SDK's CLI `main()` entry point.

## Behaviour

- Pi authentication and model availability use Pi's own model runtime: existing OAuth sessions, stored API keys, inherited provider environment variables, and models configured in `models.json`. Pi continues to own credential loading and refresh. The model picker and session use the same SDK package and Pi profile. The generic picker includes global providers without loading project code; the live picker also includes providers from trusted project extensions in that session. A model that cannot be resolved under the selected provider does not silently switch to another provider.
- Keep the current trust boundary: do not load project extensions, packages, or project settings that Pi's non-interactive CLI would not trust. Load required Vocs Code extensions before accepting the first prompt. A missing approval path fails closed. Keep approval dialogs and cancellation, commands, tools, Fast mode, and streaming and stop behaviour.
- Resume the same Pi JSONL session in either mode and continue in the same working directory. Changing modes affects the next launch, not running sessions. Keep the existing Vocs Code transcript and session references intact.
- Add a Pi runtime mode setting under Harnesses. A CLI wrapper without a resolvable SDK, an incompatible installed SDK, or configured CLI-only extra arguments in SDK mode must produce an actionable message (select a supported Pi install, clear the CLI arguments, or select CLI mode), not be silently ignored. CLI mode keeps existing binary and argument handling. The managed Pi installer and update check must offer an SDK-compatible release when SDK mode is selected; the app must not recommend updating to a release it cannot load.

## Test seams

| Seam | What it must prove |
| --- | --- |
| Runtime resolution and settings tests | Existing settings default to SDK; an explicit CLI choice keeps the old launch; selected installation wins; unsupported cases tell the user what to do. Cover npm symlink and Windows shim handling, plus a packaged app smoke. |
| Actual SDK child and local fake provider | Put a fake credential and custom model in a temporary Pi profile. Both CLI and SDK list it; the SDK streams a reply that requires the stored credential. With no credential the model is unavailable. Verify the profile override and that neither launch nor catalog output leaks credentials. A local fixture does not prove live OAuth refresh. |
| SDK resource and approval integration | Trusted provider extensions load and untrusted project code does not execute. Missing approval readiness blocks the first turn; approval, denial and cancellation behave as in CLI mode. Denial prevents execution. |
| Session lifecycle and E2E | Resume a pre-existing CLI session with the SDK, switch back, and verify the same Pi session history is used. Cover settings/model picker, streaming, stop and failed startup; run the relevant existing E2E and session completion ownership checks. |

## Prior art

Use the existing Pi harness adapter and startup readiness, approval and resume tests. The bundled subagent extension already uses the installed Pi SDK. Use Pi's own SDK model runtime and session manager instead of a Vocs Code credential parser or transcript migration.

## Slices

| ID | Slice | Depends on | Owns | Acceptance |
| --- | --- | --- | --- | --- |
| S1 | SDK process and shared Pi profile | — | New child entry under `resources/pi/`, SDK runtime resolution, new SDK process tests | The actual child discovers and streams from the CLI-format fixture profile; runtime and project trust tests pass. L0–L1. |
| S2 | Main chat and catalog on the SDK by default; explicit CLI mode | S1 | `src/main/harness/`, managed Pi install/update routing, settings types/defaults and Harnesses UI, acceptance tests and user docs | Authenticated model picker, approvals, new/resumed chat, stop, and CLI compatibility pass. L0–L3, plus packaged smoke. |

- [ ] S1 — SDK process and shared Pi profile
- [ ] S2 — Main chat and catalog on the SDK by default

## Out of scope

An in-app Pi sign-in UI, changing Vox Bot's runtime, bundling a new Pi dependency, and adding a separate credential store.
