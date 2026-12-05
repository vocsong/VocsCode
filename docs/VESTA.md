# Vox Bot

A floating in-app assistant that drives Vocs Code itself — setting up MCP servers, starting sessions, tidying branches — through a fixed allowlist of app capabilities.

Vox Bot was formerly called Vesta. The rename is display-only: the code keeps its `Vesta` symbols, the `agent:*` channels and the `settings.agent` keys. It is not Voxy, the owner's external assistant (an OpenAI dot), which will reach Vox Bot through MCP later.

## Why it exists

Configuring an MCP server by hand means knowing the transport, the command line or endpoint, and which environment variable holds the token. That is a lot of ceremony for "set up this server". Vox Bot turns it into a sentence — and the same machinery generalises, because everything the user can do in this app is already an IPC channel.

## The allowlist is the security boundary

`handlers.ts` is a transport-agnostic registry whose channels include `secrets:set` and `terminal:input`, which is raw keystrokes into a live PTY. Handing a model `registry.invoke` would be handing it a remote shell. So the default is closed: a capability exists in `AGENT_CAPABILITIES` (`src/shared/agent-manifest.ts`) or it does not exist.

- The tier is a function of the request, not just the channel. An `http` MCP probe is a network read; a **stdio** probe runs a command line the model chose, so it is gated.
- Secrets never reach the model. Vox Bot learns only that `${GITHUB_TOKEN}` is *required*; the value goes from the renderer to the OS keychain and never enters the transcript, the history or a provider request.
- Vox Bot runs on **pi** as a hermetic run: no session file, no built-in tools, and no user extensions, skills, prompt templates or context files — only the capability bridge. It has no shell, no filesystem and no network of its own: if a job needs any of those, it says so.

## Adding a capability

Append an entry to `AGENT_CAPABILITIES`. Rules of thumb:

- Prefer a channel that already narrows the blast radius over a general one. Global MCP servers go through `mcp:import` (merge by id) rather than `settings:update`, which would expose all of settings.
- `description` is the model's only documentation. Say what the tool is for and what to read first.
- Give bulky replies a `project`, or the model's context fills with session metadata.
- Anything that deletes, pushes, merges or spends money is `destructive`.

## Model

Vox Bot uses pi's own providers and models. `settings.agentModel` pins one from pi's catalog (the Settings → Vox Bot & utility picker lists them); unset means pi's default model. The panel shows the model pi reports for the run, so a weak pick is diagnosable rather than mysterious.

## Not yet

- Repo-scoped chat on the right-panel MCP tab (the component takes a scope prop cleanly).
- Conversation persistence across restarts; today the transcript is in-memory and clearing it restarts the pi process.
- A second persona. The runtime is general, but one assistant that can do more beats several that each do less.
