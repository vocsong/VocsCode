# Install, import and update

The [README](../README.md#install) has the short version. This page has the details.

## Installers

Grab the latest installer from [Releases](https://github.com/vocsong/VocsCode/releases/latest). No Node.js required.

| Platform | File |
| --- | --- |
| Windows 10+ | `Vocs-Code-<version>-win-x64.exe` |
| macOS (Apple silicon) | `Vocs-Code-<version>-mac-arm64.dmg` |
| macOS (Intel) | `Vocs-Code-<version>-mac-x64.dmg` |
| Linux | `Vocs-Code-<version>-linux-x86_64.AppImage` |

## First-run prompts

Installers are not yet signed with a publisher certificate, so expect one first-run prompt.

### Windows

SmartScreen → **More info → Run anyway**.

### macOS

Apple has not verified the app, so the first open takes a trip through System Settings. Right-click → **Open** no longer gets past this on macOS 15 and later.

1. Opening the app shows **"Vocs Code.app" Not Opened** with only **Move to Trash** and **Done**. Click **Done**.

   <img src="images/macos-not-opened.png" alt="macOS dialog: &quot;Vocs Code.app&quot; Not Opened, with Move to Trash and Done buttons" width="260">
2. Open **System Settings → Privacy & Security** and scroll down to **Security**. Next to **"Vocs Code.app" was blocked to protect your Mac**, click **Open Anyway**. The button stays there for about an hour after the blocked open.

   <img src="images/macos-privacy-security-open-anyway.png" alt="System Settings, Privacy &amp; Security: &quot;Vocs Code.app&quot; was blocked to protect your Mac, with an Open Anyway button" width="520">
3. macOS asks once more. Click **Open Anyway** — not the highlighted **Move to Trash** — and enter your password if asked. Later opens go straight in.

   <img src="images/macos-open-anyway-confirm.png" alt="macOS dialog: Open &quot;Vocs Code.app&quot;?, with Move to Trash, Open Anyway and Done buttons" width="260">

If **Open Anyway** never appears, clear the download quarantine flag from Terminal instead. This skips Apple's malware check, so only do it for a build downloaded from this repository's Releases page:

```bash
xattr -dr com.apple.quarantine "/Applications/Vocs Code.app"
```

## First launch

The app starts with no agent configured. The setup guide walks you through picking one agent, installing what's missing, signing in or adding an API key, and choosing a model. You can reopen it any time from **Settings → Harnesses**. Keys are stored in your OS keychain, never in a repository. [First-time setup and recovery](ONBOARDING.md) covers subscription versus API routes and billing caveats.

## Import Claude Code and Codex chats

Choose **Import chats** during setup, or open **Settings → Import chats** later. Scan a source, select conversations, then import them into their original project folders in the sidebar. Imported chats are copied into Vocs Code; the original histories stay intact, and repeated imports skip conversations already represented in Vocs Code, including its ordinary Claude and Codex sessions. If the chat was saved but project-folder registration failed, scan again (even after reopening the picker) and choose **Repair registration** on the saved chat. This repairs the folder settings without copying or rewriting the conversation.

### What gets imported

The importer reads Claude Code's `~/.claude/projects` and Codex's `~/.codex/sessions` and `archived_sessions` (including `CLAUDE_CONFIG_DIR` / `CODEX_HOME` overrides). It copies user and assistant text with titles and timestamps; tool activity, attachments, analysis, subagents, configuration and credentials are excluded. Continuing starts a fresh agent session with a bounded text handoff of the conversation, using Ask permissions. Project directories must still be accessible; an import does not copy the project's files. Only recognized local JSONL formats are supported.

Scans are bounded and report skipped files by reason: empty/no conversation text, subagent history, missing project metadata, invalid/unrecognized history, unsupported linked Codex history, size limits, remaining scan budget or unreadable files. Directory scan failures are reported separately.

### How histories are resolved

Claude parent-linked histories and partial-compaction preservation metadata are resolved before importing conversation text, so retained messages keep their logical order and rewound branches do not reappear in the transcript or continuation context. Empty `/clear` command artifacts are removed without dropping non-empty accepted conversation around a clear.

Codex rollback events are applied before import, so discarded turns are excluded from both the displayed history and the context used to continue or fork the chat. Codex histories that inherit another rollout through `history_base` are explicitly skipped as unsupported rather than imported with missing context; standalone legacy and paginated histories remain supported. A refused linked history also prevents falling back to an older file for the same thread.

## Updates

The desktop app checks GitHub Releases at startup and every hour while open. It downloads updates in the background and shows progress beside **Settings** in the sidebar. Once the download is ready and your sessions are idle, choose **Install update** there to restart Vocs Code. On Windows and Linux, downloaded updates also install when you quit. To check immediately, open **Settings → About & doctor → Check for updates**. See [Releasing](RELEASING.md#in-app-auto-update) for platform support.

## Run from source

You'll need Node 22+, npm and Git:

```bash
git clone -b master https://github.com/vocsong/VocsCode.git && cd VocsCode && npm run setup
```

That installs everything (including dev dependencies, even if your environment sets `NODE_ENV=production`) and launches the app in dev mode. For later updates, quit the source-built app first, then run `npm run update`. It pulls the latest changes, reinstalls dependencies from `package-lock.json` without rewriting it, rebuilds, and relaunches the app. Git still stops the update if pulling would overwrite local changes.
