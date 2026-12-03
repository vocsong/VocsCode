# Logs & Environment Variables Reference

Operational details moved out of the README.

## Logs

The main process writes every line it logs to `<userData>/logs/main.log` (2 MB, one rotated `main.log.1` behind it) as well as the console:

| Platform | Path |
| --- | --- |
| Windows | `%APPDATA%\Vocs Code\logs\main.log` |
| macOS | `~/Library/Application Support/Vocs Code/logs/main.log` |
| Linux | `~/.config/Vocs Code/logs/main.log` |

The first lines of every run name the version, the user-data directory and the log file path itself, so a bug report can quote them.

### What gets logged

Levels: `ERROR` is something that broke a feature or the app (a harness that failed to start, a renderer crash, a fatal harness error). `WARN` is a recoverable failure or a suspicious state (a corrupt store quarantined, a failed IPC call, a timed-out `git`, a key that could not be decrypted). `INFO` is the timeline of what happened (sessions created and deleted, harnesses started and stopped, turns, approvals, terminals). `DEBUG` is only kept in development or with `VOCS_CODE_DEBUG=1` (harness stderr, resolved MCP servers, non-zero `git` probes, settings keys).

Session lines are prefixed `[<sessionId>]`, so `grep s_abc123 main.log` is one session's history: `starting <harness>`, `<harness> started in <n>ms`, `turn completed in <s>s (<in> in / <out> out) $<cost>`, `approval <id> requested … → allow|deny`, `harness stopped`, `<harness> fatal error`, `permission mode ask → full-auto`, `session deleted`.

Renderer failures reach the same file: React render errors, uncaught exceptions and unhandled rejections arrive as `renderer error at <source>: <message>` followed by the stack (via `app:rendererError`, capped at 20 per minute), and the renderer's own `console.error`/`console.warn` output as `[renderer console] …` — in every build, not just development. A crashed renderer is reloaded a bounded number of times (`renderer process gone: … reloading (n/limit)`). Chromium helper processes dying (`renderer process gone`, `GPU process gone`), an unresponsive window, a failed page load and a broken preload script are logged too.

Store corruption is never silent: a `settings.json`, `sessions.json`, `secrets.json`, `analytics.json` or terminal snapshot that is not valid JSON is copied to `<file>.corrupt-<timestamp>` and a `WARN` names both paths; a transcript with unparsable lines reports how many were skipped.

Secrets never appear. Log lines name provider ids, never keys, and every line passes through a redaction filter before it is written (`sk-…`, `gsk_…`, `xai-…`, `AIza…`, GitHub tokens, `Bearer …` headers and any `api_key=…`/`"apiKey": "…"`/`token: …` assignment become `[redacted]`). The filter is a safety net for harness stderr and error messages that echo a request, not a licence to log keys.

Warnings worth grepping for when the window stops responding:

- `main event loop stalled <n>ms` — the main process blocked, which is the same thing as a window that dispatches no clicks or keystrokes. The line before it usually names the cause.
- `renderer longtask|input-delay|loop-lag <n>ms` — the renderer blocked instead: one script task ran too long (typically an unbounded render), so input queued behind it.
- `slow ipc <channel>: <n>ms` — one IPC handler held the main process that long.
- `the window became unresponsive` / `renderer process gone` — Chromium's own verdict on the renderer; the lines before it say what it was doing.

Worth grepping for when a feature misbehaves:

- `ipc <channel> failed: <error>` — the main-process side of every error toast the renderer shows.
- `<harness> failed to start after <n>ms` and the `spawning <harness>: <path> (<source> runtime)` line above it — which binary was used and why it did not come up.
- `is not valid JSON` / `skipped <n> unparsable line(s)` — a store or transcript was damaged and quarantined.
- `could not decrypt the stored API key for <provider>` — the OS keychain no longer opens the stored key; re-enter it.
- `Antigravity stopped sending updates without confirming the turn ended` — the CLI sent reply text but did not return a turn result after three quiet minutes with no known running tool or pending approval. Vocs Code keeps the reply and stops the CLI instead of marking the turn complete. Interrupt also stops an unresponsive CLI if the prompt has not ended after five seconds. Check the workspace for any changes before resending; queued messages are not replayed after this recovery.
- `git … timed out` / `gh … timed out` — why the Changes or Branches panel is missing data.
- `log file … is not writable` (console only) — the log itself could not be opened; this run is console-only.

## Credential endpoint transport

App-managed provider URLs (catalogs, native chat, background titles/knowledge and cloud dictation)
and relay overrides require HTTPS/WSS outside literal loopback: `localhost`, normalized IPv4
`127.0.0.0/8`, or IPv6 `::1`. HTTP/WS on private LAN addresses is refused; there is no insecure
LAN override. Unsupported schemes, malformed URLs and URL user information are refused without
including the supplied URL in the error. Put provider keys in the secret store, not URL userinfo.

Provider endpoint edits are validated before settings are written. Legacy unsafe settings still
load and permit unrelated saves, but the endpoint is refused at use; repair it in Settings →
Providers & keys. App-owned SDK requests also validate their actual URL (including SDK environment
defaults). Credential-bearing fetches do not follow redirects: configure the final HTTPS endpoint.
Configured Claude/Codex routes are validated before app keys are handed to the external runtime;
CLI-owned configuration and MCP transports are separate policies, not covered by this check.

## Remote relay operations

The relay and landing deploy separately. The relay deploys with each release: the `vX.Y.Z` tag
push starts `.github/workflows/deploy-relay.yml`, which publishes once the protected
`relay-production` environment is approved (release tags only; it holds the
`CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets). A `develop` merge never deploys it.
The landing Worker (`code.vocs.io`) is owned by the separate `vocs.io` repo and deploys with
`npm run deploy:code`. Neither deploy provisions the GitHub OAuth app or rotates the enrollment
secret. For manual deploy, rollback, verification and secret-rotation instructions see
[`relay/README.md`](../relay/README.md) and the live checklist in
[`REMOTE-ACCESS-ROADMAP.md`](./REMOTE-ACCESS-ROADMAP.md#appendix-a--live-verification-checklist).
Deploy the per-account relay before the landing assertion code, then set `workers_dev: false` so browser requests cannot bypass the live GitHub gate. The production rollout needs the same `ACCOUNT_ASSERTION_SECRET` on both Workers; see `relay/README.md`.

The account-isolated relay requires `ACCOUNT_ASSERTION_SECRET` to match on the landing and relay,
plus a stable relay-only `DEVICE_ROUTE_SECRET` for account-tagged device ids; do not rotate the latter
without a device-id migration. See `relay/README.md` before changing either secret.

The proof-of-possession relay (access tokens, sealed pairing delivery, socket tickets) has been live
since 2026-09-25 and is incompatible with older desktops: they cannot connect until they run the new
code, but keep their pairings. Desktop log lines worth grepping: `remote: this computer is no
longer registered with the relay` (its credential was rejected — revoked, or a different relay; it
falls back to enrolling and keeps its identity), `remote: forgot N browser pairing(s)` (reconciled
against the relay's registry; the offline mirror was re-keyed), `remote: pairing refused by the relay`
and `…maximum number of paired devices` (the per-account cap: ten browsers, five computers),
`remote: waiting for this computer to be added in the browser (Connect with Vocs)` and
`remote: this computer was added in the browser (device …)` (the signed-in path; it gives up after
ten minutes with `the sign-in page expired`).

## Environment variables

None of these are required to run the app; they exist for headless runs and the test suites.

| Variable | Read by | Effect |
| --- | --- | --- |
| `VOCS_CODE_USER_DATA` | main process | Overrides Electron's userData directory, so a run gets isolated settings, sessions and keychain entries. |
| `VOCS_CODE_SKILL_SYNC` | main process | `0` stops syncing the bundled v* playbook skills into the Claude, Codex and Pi skill folders. A run with `VOCS_CODE_USER_DATA` (every E2E suite) never syncs unless this is `1`, so tests cannot write to the real harness homes. |
| `VOCS_CODE_PR_ANALYTICS_DISABLE` | main process | `1` disables GitHub pull request analytics refreshes on startup, tab entry, and the sync heartbeat. Cached PR records remain readable; used by offline E2E with a seeded `analytics.json`. |
| `VOCS_CODE_DEBUG` | main process | `1` keeps debug-level lines (harness stderr, MCP resolution, git probes, renderer `console.log`) in a packaged build. Renderer warnings and errors are logged regardless. |
| `VOCS_CODE_ACCOUNT_REALM` | main process | `staging` points Settings → Vocs account at the staging identity and Hub services (`vocs-login-staging`, `vocs-mcp-staging`). Anything else, or unset, uses production (`auth.vocs.io`, `mcp.vocs.io`). |
| `VOCS_CODE_WEB` | main process | `1` starts the localhost web client: serves the built renderer (`npm run build` first) at `http://localhost:5177/?token=…` and bridges the same handler registry to a browser tab. See docs/REMOTE-ACCESS.md. |
| `VOCS_CODE_WEB_PORT` | main process | Port for the web client. Defaults to `5177`. |
| `VOCS_CODE_RELAY_URL` | main process | Relay for remote access instead of `https://code.vocs.io`; requires HTTPS except literal loopback, e.g. `http://localhost:8787` for a local `wrangler dev`. There is no insecure LAN override or setting for it; `e2e.remote` uses it to reach the test relay. |
| `VOCS_CODE_SCREENSHOT` | main process | Writes a PNG of the window to this path once the UI has settled, then continues running. |
| `VOCS_CODE_SCREENSHOT_DELAY` | main process | Milliseconds to wait before that screenshot. Defaults to `2500`. |
| `VOCS_CODE_AUTOQUIT` | main process | Quits the app after this many milliseconds. Used to bound headless runs. |
| `VOCS_CODE_SESSION_ID` | `builders.mjs` | The app sets its session ID (not a provider resume ID) for session harness processes, Native shell commands, and session terminal tabs. The app clears any inherited ID at startup so sessionless processes do not receive it. Cursor's SDK has no env option. `builders.mjs` uses it to identify the Lead session. |
| `VOCS_CODE_PERMISSION_MODE` | pi extension | Initial permission mode handed to `resources/pi/vocs-code-approvals.ts`. Set by the app when it spawns pi. |
| `VOCS_CODE_MODE_FILE` | pi extension | Path the extension re-reads before each approval, so mode changes mid-session take effect. Set by the app. |
| `VOCS_CODE` | child harnesses | Set to `1` so a spawned agent can tell it is running inside this app. |
| `VOCS_READINESS_GH` | `scripts/pr-readiness.mjs` | Test-only seam for a fake `gh`; leave unset in normal use. `.js`, `.mjs`, and `.cjs` overrides run with Node. |

### Test-only switches

| Variable | Effect |
| --- | --- |
| `HARNESS_SMOKE=1` | Opts into `tests/smoke.live.test.ts`, which drives real runtimes. Without it the suite skips. |
| `HARNESS_SMOKE_ONLY` | Comma-separated harness ids to exercise, for example `codex,pi,native`. |
| `HARNESS_SMOKE_ACP_AGENT` | ACP agent preset to test. Defaults to `dsh`. |
| `HARNESS_SMOKE_VERBOSE` | Prints every harness event during the smoke run. |
| `HARNESS_E2E=1` | Opts into the Playwright suites, which launch the built app from `out/`. |
| `HARNESS_E2E_HARNESS` | Which harness the e2e session uses, for example `native`. |
| `VOCS_CODE_E2E_UI=1` | Opts into `tests/e2e.vision.test.ts`. Runs with every provider key stripped from the environment, so it never reaches a provider. |
| `HARNESS_E2E_EXE` | Path to a packaged binary (`dist/win-unpacked/Vocs Code.exe`); the terminal e2e drives it instead of `out/`. |
| `VOCS_CODE_WHISPER_INTEGRATION=1` | Opts into `tests/dictation-whisper.integration.test.ts`, which downloads the pinned whisper.cpp build and a model and transcribes a real clip. |
| `VOCS_CODE_WHISPER_COMPUTE=gpu` | Runs that test on the CUDA build instead of the CPU one; it fails rather than accept a CPU fallback. |
| `VOCS_CODE_WHISPER_CACHE` | Directory that test downloads into, so repeated runs reuse the files. |

The live suites need the corresponding runtime installed and logged in, and they spend real API credit.
