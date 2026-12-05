# First-time setup and recovery

The guide sets up **one working agent**, not every engine or utility service. Open it on first run,
from Home → **Setup guide**, Settings → **Harnesses**, the **Harness logins** card in Providers &
keys, or **More options in the setup guide** in New Session's setup checklist. The New Session
overlay keeps the unsent prompt and options beneath it. Closing setup reloads that dialog's catalog.

## Setup steps in New Session and Settings

Every harness choice in New Session is checked the same way: **Install → Sign in → Models**
(`src/shared/setup-steps.ts`). Each card shows one plain status: **Ready**, **Needs install**,
**Needs sign-in**, **Sign-in unconfirmed**, **No models**, **Needs an API key** (the built-in loop),
or **Sign-in at start** (ACP agents that own their sign-in). An unconfirmed sign-in is never shown
as Ready.

When a session can't start — nothing installed, or no models at all — the model panel becomes a
setup checklist with one primary action on the first unfinished step: **Install …**, **Sign in
with …**, **Add an API key**, **Get the Antigravity CLI** or **Retry**. When a session can start
but something needs attention — signed out while an API route still lists models, an unconfirmed
sign-in, or saved suggestions after a failed catalog check — the picker stays and a one-step notice
above it offers the same action. **Recheck** reruns the checks, and the models load as soon as the
step is done, with no restart. A failed install keeps its installer output and the retry.

If the failing runtime is one you pinned (a path override, or a bundled-only Claude/Codex choice),
installing another copy can't help, so the action is **Check the path** instead. **Use a different
installation…** edits the executable or Pi SDK path right there and saves it to Settings, keeping
the draft; **All options in Settings → Harnesses** closes the dialog and opens that harness's row
with **Advanced** expanded. ACP agents other than DeepSeek Harness are started, not checked, so
their install step says so rather than suggesting DeepSeek Harness.

Settings → **Harnesses** lists the same choices in the same groups, each with its three steps and
the same next action. Runtime choices, path overrides and extra arguments are under **Advanced** on
the row they affect, together with the setup guide, the installer/updater and the vendor docs.
Settings never starts a model probe by itself; it shows a catalog New Session already loaded.

The **Pi** card under **SDK** is checked against the SDK a session would load, not the Pi CLI: see
the Pi route below.

## Five steps

1. **Choose an agent.** Claude, Codex and Google Antigravity support eligible vendor subscriptions. Native uses an API
   key or local server; Pi supports its provider sign-ins and API credentials. Other engines are
   under advanced choices. A consumer subscription and an API account are different products.
2. **Connect.** Inspect the selected executable, app SDK and prerequisites. Install only what is
   missing, sign in through the vendor's flow, or explicitly save an API key. After terminal sign-in,
   select **Recheck setup**. Cursor browser sign-in rechecks automatically if the guide is still
   open. If you closed it while sign-in was pending, reopen the guide or select **Refresh logins**
   after completing sign-in.
3. **Models.** Check the catalog and select a model, or let a subscription-backed agent choose its
   default. Failed requests can show fallback suggestions, but those are not verified access.
   An explicit unverified bypass permits exploration without labelling setup ready.
4. **Optional.** A dedicated utility model and Vox Bot are separate from the coding-session route.
   They are not prerequisites for using Claude or ChatGPT subscriptions. API utilities can have
   separate billing; configure them later in Settings → Vox Bot & utility if needed.
5. **Start.** Finish saves the default harness/model and utility choice. Choose New session, check
   the project, agent and model, then send the first prompt yourself. Existing sessions and
   remembered per-project session choices are not rewritten.

**Finish setup** and **Skip setup** explicitly persist completion. **×** only dismisses an unfinished
setup for this app run; it returns on restart and can always be reopened. Importing conversations
is optional and does not mark onboarding complete. Unsaved API-key drafts survive Back/Next and
visits to Import within the guide; dismissing the guide does not persist those drafts.

## Subscription and API routes

- **Claude:** Sign in with Claude runs the selected runtime's `auth login --claudeai`. The API route
  is a separate, explicit choice and uses the existing Claude `useProviderKey` setting. Installing
  a second CLI is not required when the app's bundled runtime and SDK work.
- **Codex:** Sign in with ChatGPT runs the selected runtime's `login`; device sign-in adds
  `--device-auth`. Configured OpenAI/Codex environment or app API credentials can affect billing
  even when CLI status detects a subscription. The guide warns about this; it does **not** change
  existing adapter credential precedence. For subscription-only intent, review those keys before
  sending a prompt.
- **Pi:** The guide launches Pi without sessions, extensions, skills, prompt templates or themes.
  Run `/login` there, finish the provider flow, then return and recheck. A Pi installation currently
  requires Node.js 22.19+ and npm. In New Session → **Harness**, **Pi** appears in both the **SDK**
  and **CLI / RPC** groups. CLI is the normal choice for Pi and uses the usual binary override, wrappers,
  extra arguments, installer and updates. SDK is an opt-in saved only for that chat; existing Pi
  chats without a choice stay on CLI. Both use the same Pi profile (`~/.pi/agent` or
  `PI_CODING_AGENT_DIR`), so signing in with Pi CLI also signs in the SDK. The SDK uses that
  profile and inherited environment, not provider keys saved in Vocs Code. It requires
  Pi 1.8.0. The SDK is chosen in this order: **Pi SDK path** (Settings → Harnesses → Pi under
  SDK → Advanced), then the copy Vocs Code installs, then the Pi executable on PATH. When none of
  them is 1.8.0, the card says **Needs install** and **Install Pi SDK 1.8.0** installs that exact
  version into `<userData>/runtime/pi-sdk/1.8.0` with npm, leaving the Pi CLI and its version alone.
  Installing over a failing **Pi SDK path** also clears that path, so the new copy is used; a path
  changed while the install runs is kept, and **Reinstall Pi SDK** never clears one. With only the
  app-installed SDK and no Pi CLI, **Sign in to a provider** opens that install's own `pi` to run
  `/login` against the same profile.
  SDK chats keep Pi's four built-in extensions: llama.cpp, codemode, tool search, and MCP.
  For native MCP sign-in or diagnostics, open interactive Pi using the CLI from the selected SDK
  installation, not an unrelated `pi` on PATH. For the app-installed SDK, use
  `<SDK install prefix>/pi.cmd` on Windows or `<SDK install prefix>/bin/pi` on macOS/Linux.
  Launch it from the same session working directory, with the same Pi profile and any extensions
  that register the server loaded.
  Run `/mcp login <server>` there to sign in or `/mcp` for details the SDK chat doesn't show.
  After signing in or fixing the issue, run `/mcp reconnect <server>` in the SDK chat.
  A failed SDK chat never falls back to CLI; choose **Pi** under **CLI / RPC** in a new chat to keep
  working. Vox Bot is unaffected.
- **Google Antigravity.** Install Antigravity CLI (`agy`) 1.5.12 or newer. Open **Sign in with
  Google** to run `agy acp --login` in the vendor's terminal flow, then select **Recheck setup**.
  A saved CLI login is detected automatically. Select **Open Antigravity usage**, then type `/usage`
  in the interactive CLI to see Google's remaining quota and reset times. The same action is
  available under **Provider usage links** in the right-hand **Usage** panel. Choose **Google
  Antigravity** in New Session, send your first prompt on the default Gemini model, then pick from
  the account's advertised models.
  If the app cannot find an installed CLI, set its executable under **Settings → Harnesses →
  Google Antigravity → Advanced**. [Google's install guide](https://antigravity.google/docs/getting-started?tab=cli)
- **Native/local:** Choose a configured API provider or local server. Local servers do not require
  a cloud key. Start the server and expose its model catalog; retry when it becomes available.
  Endpoint/model customization remains in Settings → Providers & keys.
- **Cursor:** In **Settings → Providers & keys → Harness logins**, open Cursor’s setup guide and
  select **Sign in with Cursor** from the desktop app. Finish on the official Cursor website while
  the guide waits. The bundled SDK saves an expiring API key in `~/.cursor/sdk/auth.json`. No
  Cursor CLI is required. If the browser flow fails or times out, retry or enter your own Cursor
  API key. Browser sign-in requires the default Cursor backend. If you set `CURSOR_BACKEND_URL`
  to a different backend, remove the override and restart Vocs Code before signing in, or use a
  configured Cursor API key. An existing configured key still takes precedence over the SDK account
  key. Neither sign-in nor a returned catalog guarantees plan inclusion, quota, or billing terms.
- **ACP:** Select and configure an ACP agent and follow that agent’s own provider instructions.

A successful terminal launcher is **not** successful authentication. Executable availability, configured
credentials, CLI-reported sign-in, a returned catalog, and paid model entitlement are distinct.
Neither a saved key nor a catalog response proves quota, plan inclusion or the validity of every
listed model. Setup sends no coding-session or paid test prompt; it only probes runtimes and
requests model metadata. Vendor sign-in and installation are explicit actions.

## Missing components and retry

- Node/npm are installer prerequisites, not requirements for an already-working native bundled
  Claude/Codex executable. Git is needed for repository/worktree features.
- A missing app SDK is repaired by repairing/reinstalling Vocs Code, **not** installing an unrelated
  CLI. A missing bundled-only runtime is also a repair case; it no longer silently selects a
  different PATH executable. Explicit binary overrides still take precedence.
- A pinned executable or bundled selection is not replaced by the guide's npm installer. Change
  the runtime choice explicitly in Settings → Harnesses if a replacement is intended.
- Installation failures retain the log and allow retry. Installer success triggers another check;
  it is not proof that the selected binary changed to the registry's latest version.
- After installing a prerequisite, restart Vocs Code if its environment/PATH changed, then recheck.
  If a terminal cannot be opened, the guide reports failure and retains retry controls.

## Credential and authorization boundaries

Keys are submitted only by **Save key**, via the existing `secrets:set` vault boundary. Failed saves
retain the draft; a late acknowledgment clears only the submitted value, not newer edits. The
wizard cannot advance or close while its credential save is pending. If OS encryption is
unavailable, it explains the fallback and requires acknowledgment before the first write.

`harness:setup` exposes requirement and credential-source flags, not key values or vendor account
identifiers. `harness:login` accepts only a supported harness and optional device flag. Only the
local desktop owner's main frame may launch it: renderer-supplied executables, arguments, working
directories and authority fields are rejected, and remote/agent channel allowlists do not expose
it. Main chooses the resolved runtime, fixed vendor arguments and a private, non-project working
directory. Windows quoting uses encoded PowerShell; macOS uses a quoted, self-removing launcher;
Linux passes separate executable/argument entries to a terminal.

Antigravity keeps Google credentials in its own login store. The app checks the active account with
an ACP session-list request. ACP does not report Google account quota. The **Open Antigravity usage**
button opens Google's interactive CLI; Vocs Code does not type `/usage`, scrape the result, or
check quota in headless mode. Setup and usage actions do not submit model prompts.

From any desktop session, `/usage` opens the right-hand **Usage** panel. **Subscription limits**
show the available percentages and reset times near the top, separate from session spend and
context. **Provider usage links** are below the session details:

- **Codex:** ChatGPT limits load once when you open the view. In a Codex session with the CLI
  installed, the panel can verify a newly saved login even if the setup status is stale. Both
  modes use the same CLI account. This is not API-key billing. You can retry or refresh manually;
  the panel does not poll.
- **Claude:** In a Claude session, the panel shows recent plan windows the running SDK reported
  during normal work. It never starts Claude just to check usage. If no recent values were
  reported, or you want every window, open [Claude’s usage page](https://claude.ai/settings/usage).
- **Antigravity:** Under **Provider usage links**, use **Open CLI**, then type `/usage`. ACP does
  not carry account limits, and [Google does not support headless wrappers on consumer plans](https://antigravity.google/docs/faq/#can-i-use-antigravity-cli-headless-mode-in-third-party-coding-agents-or-automate-account-switching).
- **Cursor:** Use the official usage dashboard. Check which account your browser is signed into.

Pi and custom ACP agents can use other accounts or API keys. Vocs Code cannot infer those limits
from the session’s model or token count.

Rechecks invalidate PATH/probe caches. Runtime, main availability, renderer availability and
catalog request ordering prevent discarded in-flight results from reviving stale setup failures.

## Verification

See the onboarding row in [TESTING.md](TESTING.md). Offline tests cover prerequisite decisions,
SDK repair, pinned/bundled runtime intent, unknown authentication, fixed launch arguments and
quoting, desktop dispatch authorization, stale checks, draft/save failures, and modal focus.

`e2e.harness-setup` drives the New Session checklist for an unusable Pi SDK off the real
main-process SDK probe: a failed install (npm kept off PATH, so no network), an in-place path change
that keeps the draft, and the hand-off to the expanded Settings row.

The guarded `e2e.models`, `e2e.vision`, `e2e.instructions` and `e2e.session-view` suites exercise
clean profiles, real IPC and persistence, first-run choices, Settings/Home recovery, dismissal versus skip/restart,
import, compact layout, subscription choices without mandatory API keys, and API/local catalog
failure → retry → model persistence → restart. API tests use only a fake key and a loopback server;
they assert catalog request counts and no coding session creation. Home recovery also preserves agent/model
defaults and restores keyboard focus without creating a session. Vendor credential homes and
Windows APPDATA/LOCALAPPDATA must exist as isolated directories: Codex refuses a nonexistent
explicit CODEX_HOME. The OpenAI-wire catalog client retries a 503 once before reporting failure.

Screenshots from isolated Electron profiles are generated under `tests/artifacts/onboarding-*.png`.
Offline launcher tests are not live OAuth certification. Real vendor consent/login, paid access,
macOS/Linux terminal UX and packaged-installer repair still require separate qualification; do not
infer those from catalog checks or from a green Windows development-build suite.

## Reviewed screenshots

These are the real development app on the current session-view layout, using isolated fixtures,
not mockups. The API model in the summary is a loopback fixture, not evidence of paid model access.

![Choose one agent, light theme](images/onboarding-agents.png)

![ChatGPT subscription connection at 480 pixels](images/onboarding-subscription-compact.png)

![Configured choices at 480 pixels, dark theme](images/onboarding-summary-compact.png)
