---
id: convention/secrets-live-in-the-os-keychain-and-nowhere-else
title: Secrets live in the OS keychain and nowhere else
kind: convention
status: current
scope: repo
confidence: medium
claim: "API keys are stored encrypted at rest in the OS keychain and must never reach settings, logs, transcripts, the repository or MCP definitions."
keywords: [secrets, keychain, safeStorage, redaction, API keys, privacy, encryption at rest]
sources:
  - type: file
    ref: docs/OPERATIONS.md
    note: redaction filter patterns and decrypt-failure warning
  - type: file
    ref: README.md
    note: "keys in the OS keychain, encrypted at rest, private by default"
  - type: file
    ref: docs/MCP.md
    note: "invariant that keys never land in settings, logs, transcripts or the repo"
anchors:
  - file: src/main/secrets.ts
related:
  - Permission modes are per session and enforced at dispatch
created_at: 2026-09-14T11:39:57.847Z
updated_at: 2026-09-14T12:32:41.491Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.490Z
---
Provider keys are held by the main process through Electron's `safeStorage`, exposed to the renderer only through set/clear/has style channels — the renderer never receives a key to hold. On first launch the app starts with no agent configured: Settings → Harnesses shows what was detected, installs missing runtimes in one click, and takes an API key, which goes to the keychain rather than to a config file. The same rule covers MCP servers: secrets a server needs stay in the keychain, never in a repo's `.mcp.json` or a global server record.

Logging enforces the same boundary. Every line passes through a redaction filter before being written: `sk-…`, `gsk_…`, `xai-…`, `AIza…`, GitHub tokens, `Bearer …` headers and any `api_key=…` / `"apiKey": "…"` / `token: …` assignment become `[redacted]`. Log lines name provider ids, never keys. The filter exists as a safety net for harness stderr and for error messages that echo a request — it is explicitly not a licence to log keys.

Two operational consequences are worth remembering. First, keys are per user-data directory: headless or test runs that override the user-data directory get their own isolated keychain entries, so a key entered in one run is not visible in another. Second, a `could not decrypt the stored API key for <provider>` warning means the OS keychain no longer opens the stored value (a different account, a migrated profile, a reset credential store); the fix is to re-enter the key, not to look for it somewhere on disk.

