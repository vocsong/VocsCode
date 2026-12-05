# Computer use with Cua

Design decisions for computer use through [trycua/cua](https://github.com/trycua/cua). Code:
`src/main/mcp/cua.ts`, `cua-preview.ts`, `tests/cua.test.ts`. Shipped rules: [MCP.md](MCP.md) §14.

## 1. What Cua actually is

**Cua Driver is an MCP server, plus a skill. It is not a harness adapter and not a new native
tool.** A harness adapter runs an agent loop; Cua Driver has no model and no loop, so it is a tool
backend, the shape the MCP layer already transports. The native loop reaches it through its own
MCP client. The skill is agent guidance and secondary.

## 3. Runtime topology (the one real design decision)

Cua Driver's authorization mode is fixed when the process that owns the runtime starts; no tool
call can change it.

- **Shipped: a runtime per session.** Several runtimes then share one physical desktop. Two
  sessions driving the same pointer and keyboard is corruption, not a capability difference, and
  nothing records who holds the desktop.
- **Recommended, not built: one app-owned runtime.** Attach to the host's daemon where one runs;
  otherwise start one `cua-driver serve` and point every session at it, following
  `src/main/mcp/shared-server.ts`. Each session passes its Vocs Code session id as the tool
  `session` label so audit trails correlate, and the app serializes or refuses concurrent GUI work.

Do not fight the host over the mode. Report the effective mode honestly, and offer to own the
runtime only where the platform supports it and the user explicitly acknowledges it. On macOS the
honest UI is "granted by CuaDriver.app — change it there", because a runtime launched by Vocs
Code would lose the existing Accessibility and Screen Recording grants.

## 4. Two independent gates

This must not be flattened.

- **Vocs Code's gate** is per tool call, at the harness approval boundary. It is coarse, but it is
  the one the user already sees and trusts.
- **Cua Driver's gate** is per action, inside the native runtime. `standard` is promptless for
  routine operations, so it is not a substitute for the Vocs Code gate. `bounded` requires a
  reviewed capability manifest. `unrestricted` needs its own explicit acknowledgement, because
  "the agent may do anything to your desktop" is a different promise than "don't prompt me".

Cua's own rule: an origin-scoped browser manifest cannot also allow generic input tools (`click`,
`type_text`, `get_window_state`), so a browser task and a generic desktop task are two manifests
and two runtimes. The UI must not pretend otherwise.

## 9. Testing

Not built yet:

- An opt-in live suite (`HARNESS_SMOKE_ONLY=cua`, skipped with a named reason when the binary or
  the display is absent). Never stub it into passing.
- A fixture stdio server that returns a text block plus an image block, proving the image reaches
  the `tool` transcript item; it belongs with in-transcript screenshots.

## 10. Risks and non-goals

- **It drives the user's real machine**, including logged-in browser profiles and any app on the
  desktop. Prompt injection through a page the agent reads is a direct path to unintended action.
- **One pointer, one keyboard.** Concurrent sessions must be serialized or refused, not permitted
  to interleave. Nothing enforces this yet.
- **Platform honesty.** Surface the host's real state, not a green check.
- **A moving target.** Pin a minimum supported driver version and read tools dynamically. No
  minimum version is checked yet.

Non-goals:

- Do not build a Cua harness adapter.
- Do not reimplement Cua's tools natively.
- Do not bundle the binary or its updater; installation is user-initiated and visible.
- Do not let Cua's own mode substitute for Vocs Code's approval gate.
- Do not adopt Cua Fleets yet (credentials, cost, network).
