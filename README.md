# Vocs Code

**One desktop app for every coding agent.** Claude, Codex, Cursor, Google Antigravity, Pi, Microsoft FreeHand, Vocs Harness, DeepSeek and other ACP agents. Pick one per session and get the same interface, the same git workflow and the same safety rails every time.

[![Download latest](https://img.shields.io/github/v/release/vocsong/VocsCode?sort=semver&label=download)](https://github.com/vocsong/VocsCode/releases/latest)

![Vocs Code: a session with the project sidebar, the conversation and the side panel](docs/images/readme-hero.png)

## Install

Download the installer for your platform from [Releases](https://github.com/vocsong/VocsCode/releases/latest). It runs on Windows 10+, macOS (Apple silicon and Intel) and Linux (AppImage), and you don't need Node.js.

The installers aren't signed yet, so expect one prompt on the first run. On Windows, choose **More info → Run anyway**. On macOS, go to **System Settings → Privacy & Security → Open Anyway** ([step-by-step with screenshots](docs/INSTALL.md#macos)).

On first launch, a setup guide gets one agent working. It detects which runtimes you already have, installs missing ones in a click, and signs you in with your subscription or saves an API key to your OS keychain. Already using Claude Code or Codex? [Import your chats](docs/INSTALL.md#import-claude-code-and-codex-chats) into their project folders. The app updates itself in the background.

Prefer to run from source? See [Run from source](docs/INSTALL.md#run-from-source).

## What you get

### Every agent, one workflow

- **Nine engines, one interface.** Claude Agent SDK, Codex (app-server or exec), Cursor, Google Antigravity, Pi, [Microsoft FreeHand](https://github.com/microsoft/FreeHand), [Vocs Harness](https://github.com/vocsong/vocs-harness), and [ACP](https://agentclientprotocol.com) agents such as DeepSeek Harness and Gemini CLI.
- **Use the subscriptions you already pay for.** Sign in with your Claude, ChatGPT or Google account, or run Cursor on your Cursor plan, and see your remaining subscription limits right where you work.
- **One set of permissions.** Ask, Accept edits, Plan, Auto and Full access mean the same thing on every harness. When an engine can only approximate a mode, the app tells you.
- **Switch on the fly.** Change model, reasoning effort and Fast mode mid-session, steer a running turn or queue the next message, and use each harness's own slash commands.

### Work that doesn't get lost

- **Threads grouped by project**, each in its own git worktree if you want. Sessions resume after a restart, whichever agent they ran on.
- **Review before you keep it.** The Changes panel diffs every file with per-file revert and commit. Brand-new folders get a guided git setup, all the way to publishing on GitHub.
- **Side-by-side sessions.** Split the workspace into panes, preview files and images next to the conversation, and edit text in a drawer beside the Files panel.
- **Bots that own the follow-through.** Give a bot an area of work and talk to it. It opens the sessions and worktrees a request needs, tells you when something is ready, asks before it merges, and cleans up when the work lands. Claude Code and Pi.
- **`/goal` loops** with an iteration guard, and **`/housekeep`** to archive finished sessions in one reviewed batch.
- **Nothing left running.** The Processes panel lists every agent CLI, dev server and shell the app started, grouped by session, with CPU and memory, and ends leftovers in one click.

### Agents that know your project

- **MCP, set up once.** Add a server globally or in a repo's `.mcp.json` and every harness picks it up, with secrets kept in your keychain. [GitNexus](docs/MCP.md) code graphs and [Cua](docs/CUA-COMPUTER-USE.md) computer use come built in.
- **Project knowledge and memory.** A reviewed project wiki and local memory that every harness can read, so agents recall decisions and past attempts instead of rediscovering them. See [Local Knowledge and Memory](docs/INTELLIGENCE.md).
- **Built-in playbooks.** Bundled skills give agents the same way of working on every harness: plan, build test-first, verify with evidence and review before merging, whether it's a feature, a bug fix, a redesign or a refactor.
- **Shared skills.** Review a skill once in **Skills → Shared** and use it across projects with `/skill <name>`. See [Shared Skills](docs/SHARED-SKILLS.md).
- **Subagents** for Claude and Pi, defined per project and visible in the side panel. See [Subagents](docs/SUBAGENTS.md).

### Built for long days

- **A real terminal** in the side panel, `@file` mentions, file and image attachments, and voice dictation through a cloud provider or local whisper.cpp.
- **Analytics.** Spend, tokens, activity, tool reliability and code output for every session. Sign in with a Vocs account to combine every computer on one [web dashboard](https://code.vocs.io/dashboard).
- **Vox Bot**, an in-app assistant that sets up MCP servers, starts sessions and tidies branches when you ask in plain language. Every action goes through an allowlist. See [Vox Bot](docs/VESTA.md).
- **Your look.** Standard or the minimalist [Zen](docs/INTERFACE-MODES.md) layout, twenty light and dark [themes](docs/THEMES.md), and adjustable fonts and text sizes.
- **Doctor.** **Settings → About & doctor**, or `/doctor` in a session, shows which runtimes are installed and signed in, so setup is never guesswork.

### Private by default

API keys and tokens live in your OS keychain, never in a repository. A Vocs account is optional. Everything works signed out, and signing in adds the web dashboard and [Vocs MCP Hub](docs/SETTINGS.md#vocs-account) connections.

## Requirements

- **Using the app:** Windows 10+, macOS or Linux. Agent runtimes are optional and detected automatically, and the app installs the ones you're missing.
- **From source:** Node 22+, npm and Git.

### Voice and Mac app control

Use the composer microphone to dictate a coding prompt. On macOS, **Composer options → Open Freefall** launches the separately installed [Freefall](https://freefall.run/) app for speaking to and controlling other Mac apps. Freefall manages its own permissions and provider settings; Vocs Code does not forward your draft, API keys, or session and does not give coding agents desktop access through this button.

### Using FreeHand

Choose **FreeHand** in New Session or Settings → Harnesses. Install the managed Python environment, connect ChatGPT or an API key in FreeHand’s terminal, then pick a model for the new session. Windows needs a default WSL2 Linux distribution with Python 3.10+ and `python3-venv`; macOS and Linux need Python 3.10+ with `venv`. Your project must be accessible from that environment.

**Ask** prompts before each Bash command, including reads and MCP calls. **Plan** is chat-only. **Full** permits commands without review. Approved commands aren’t sandboxed. FreeHand uses its own login and trusted skills; Vocs Code keeps its MCP connections on the host.

### Using Vocs Harness

Vocs Harness (`vh`) has no download yet: follow its [quick start](https://github.com/vocsong/vocs-harness#quick-start) to build it with Rust. Vocs Code finds it on your PATH, in `~/.cargo/bin` or in `~/.local/bin`; anywhere else, set the path in **Settings → Harnesses → Vocs Harness**. It uses the provider keys saved in **Settings → Providers & keys**, its own environment, or a local model server. Models you define yourself are listed when they’re in your user-level `vh` settings, not in a project’s. Claude and ChatGPT subscriptions don’t work with it.

In **Plan** it shows a plan and stops. Pick another permission mode, then tell it to go ahead. **Plan** also blocks edits. In every other mode except **Full** it asks before editing protected files such as `.git` and `.npmrc`, and before a command that redirects output into one. It can’t tell what a script or program writes, commands aren’t sandboxed, and what the allow rules, hooks and agent files in your own `vh` setup permit runs without a prompt.

**Existing Native loop chats** remain readable. Use **Switch harness** in the session header to continue with a different harness. Review or discard the text handoff before sending. Old permissions, login details and scheduled work don’t transfer. If Native was your default, choose a replacement explicitly.

## Contributing

Vocs Code is built agent-first, so most changes land through coding agents running the same playbooks the app ships. Feature PRs go to `develop` and are squash-merged with [Conventional Commits](https://www.conventionalcommits.org/) titles, which the release bot uses to write the changelog and choose version bumps.

```bash
git clone https://github.com/vocsong/VocsCode.git && cd VocsCode && npm run setup
```

Before opening a PR, read [AGENTS.md](AGENTS.md) and the [verification guide](docs/TESTING.md#verification-tiers). [Releasing](docs/RELEASING.md) covers how a merged PR becomes an installer.

## Documentation

| Doc | What's in it |
| --- | --- |
| [Install, import and update](docs/INSTALL.md) | Installers, first-run prompts, chat import, auto-update, running from source |
| [First-time setup](docs/ONBOARDING.md) | Choosing an agent, subscription versus API routes, recovery |
| [Settings](docs/SETTINGS.md) | Where every setting lives, Vocs account and Hub connections |
| [Interface modes](docs/INTERFACE-MODES.md) and [themes](docs/THEMES.md) | Standard and Zen layouts, light/dark mode and the palettes |
| [Terminal](docs/TERMINAL.md) | Shells, tabs, shortcuts |
| [MCP servers](docs/MCP.md) | Global and per-repo servers, per-harness injection, trust model |
| [Local Knowledge and Memory](docs/INTELLIGENCE.md) and [project knowledge](docs/MEMORY.md) | Memory, the project wiki and its review rules |
| [Shared Skills](docs/SHARED-SKILLS.md) and [Subagents](docs/SUBAGENTS.md) | Reusable skills and subagent definitions |
| [Vox Bot](docs/VESTA.md) | The in-app assistant and its capability allowlist |
| [Tool reliability](docs/TOOL-RELIABILITY.md) | Harness and tool analytics, native file safeguards |
| [Architecture](docs/ARCHITECTURE.md) | Source layout, harness matrix, permission mapping, security model |
| [Testing](docs/TESTING.md), [conventions](docs/CONVENTIONS.md) and [releasing](docs/RELEASING.md) | How changes are verified, written and shipped |
| [Operations](docs/OPERATIONS.md) | Log locations and environment variables |

## License

MIT. See [LICENSE](LICENSE).
