# Pi SDK for main chat

Status: approved for implementation · 2026-11-30

Upgrade note (2026-12-04): The supported SDK pin is now 1.8.0. SDK sessions supply all four
Pi CLI built-in extensions (llama.cpp, codemode, tool search, and MCP); catalog discovery disables
MCP, codemode, and tool search, retains llama.cpp, and waits for Pi's credential writes before
exiting. Native MCP resource tools follow the same Vocs Code permission tiers as other third-party
MCP tools.

For native MCP recovery, use interactive Pi from the selected SDK installation with the same Pi
profile, session working directory, and any extensions that register the server loaded. Run
`/mcp login <server>` there to sign in or `/mcp` to see diagnostics, then run
`/mcp reconnect <server>` in the SDK session after resolving the issue. The SDK does not collect
native MCP sign-in input in chat or forward raw diagnostics; it shows fixed guidance instead.

New Session offers **Pi CLI (RPC)** and **Pi SDK** as neighboring cards in the existing Harness section. The CLI remains the default; the SDK runs in a separate process only for chats that choose it. Both use the same Pi profile, so trying the SDK does not require signing in again.

## Settled decisions

1. Both cards use the single `pi` harness ID. Save the choice in `SessionConfig.piRuntime` (`'cli'` or `'sdk'`) for that chat. Old or unspecified sessions remain on CLI. There is no global mode preference or silent fallback.
2. Pi owns the **Pi profile**: the credential store, models and settings under Pi's agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`). Users still sign in or out through the Pi CLI. Vocs Code passes the profile location to Pi, not credentials, and does not copy them into its settings, logs or IPC.

Keep the existing CLI install and update flow unchanged. The SDK requires Pi 0.87.0 and Node.js 22.19 or later. Load it from the selected CLI installation if compatible or the optional **Pi SDK path**. Keep the SDK out of Electron's main process. Reuse Pi's exported `runRpcMode()` for the wire protocol and the existing normalized `SessionEvent` adapter. The SDK process constructs the runtime through Pi's SDK API, not `pi --mode rpc` or the SDK's CLI `main()` entry point.

## Behaviour

- Pi authentication and model availability use Pi's own model runtime: existing OAuth sessions, stored API keys, inherited provider environment variables, and models configured in `models.json`. Pi continues to own credential loading and refresh. The model picker and session use the same SDK package and Pi profile. The generic picker includes global providers without loading project code; the live picker also includes providers from trusted project extensions in that session. A model that cannot be resolved under the selected provider does not silently switch to another provider.
- Keep the current trust boundary: do not load project extensions, packages, or project settings that Pi's non-interactive CLI would not trust. Load required Vocs Code extensions before accepting the first prompt. A missing approval path fails closed. Keep approval dialogs and cancellation, commands, tools, Fast mode, and streaming and stop behaviour.
- Reopening a chat uses its saved runtime and the same Pi JSONL history and working directory. Both runtimes read the Pi JSONL format; choosing a different runtime starts a separate chat rather than switching an existing one.
- CLI sessions keep existing binary/wrapper and extra argument handling, managed install/update and the seven-day model cache. SDK sessions ignore CLI arguments and probe their own catalog live. An incompatible installation or invalid SDK path reports an actionable error only in the SDK lane. A bad SDK pin never makes CLI unavailable or falls back to CLI.

## Test seams

| Seam | What it must prove |
| --- | --- |
| Runtime resolution and settings tests | CLI remains the default for Pi, including old settings. Explicit SDK installs and invalid pins do not change CLI resolution or its model cache. Cover npm symlink and Windows shim handling, plus a packaged app smoke. |
| Actual SDK child and local fake provider | Put a fake credential and custom model in a temporary Pi profile. Both CLI and SDK list it; the SDK streams a reply that requires the stored credential. With no credential the model is unavailable. Verify the profile override and that neither launch nor catalog output leaks credentials. A local fixture does not prove live OAuth refresh. |
| SDK resource and approval integration | Trusted provider extensions load and untrusted project code does not execute. Missing approval readiness blocks the first turn; approval, denial and cancellation behave as in CLI mode. Denial prevents execution. |
| Session lifecycle and E2E | Verify both cards, then restart and check that CLI and SDK chats each retain their original runtime and Pi history. An SDK startup failure must not run the CLI or affect a later CLI chat. Cover model discovery, streaming and stop; run the relevant existing E2E and session completion ownership checks. |

## Prior art

Use the existing Pi harness adapter and startup readiness, approval and resume tests. The bundled subagent extension already uses the installed Pi SDK. Use Pi's own SDK model runtime and session manager instead of a Vocs Code credential parser or transcript migration.

## Slices

| ID | Slice | Depends on | Owns | Acceptance |
| --- | --- | --- | --- | --- |
| S1 | SDK process and shared Pi profile | — | New child entry under `resources/pi/`, SDK runtime resolution, new SDK process tests | The actual child discovers and streams from the CLI-format fixture profile; runtime and project trust tests pass. L0–L1. |
| S2 | Per-chat SDK opt-in beside the default Pi CLI | S1 | `src/main/harness/`, New Session Harness cards, optional SDK path, acceptance tests and user docs | Authenticated model picker, approvals, new/resumed chat, stop and CLI compatibility pass. L0–L3, plus packaged smoke. |

- [x] S1 — SDK process and shared Pi profile
- [x] S2 — Per-chat SDK opt-in beside the default Pi CLI

## Out of scope

An in-app Pi sign-in UI, changing Vox Bot's runtime, bundling a new Pi dependency, and adding a separate credential store.
