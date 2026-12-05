# Subagents

Vocs Code ships its own subagent capability for **Pi** sessions: a bundled extension the app
owns, in place of a third-party one whose child runs never reached the app's approval gate. Runs
are permission-gated like everything else, visible in the UI and counted in analytics. **Claude**
sessions use Claude Code's own subagents; the app shows which model each runs on and edits the
project's definitions.

Code: `resources/pi/vocs-code-subagents.ts` and its sibling modules,
`src/main/harness/pi-subagents.ts`, `src/main/claude-agents.ts`. Suites:
`tests/subagent-*.test.ts`, `tests/pi-subagents.integration.test.ts`, `tests/e2e.subagents.test.ts`.

## Using subagents in a Pi session

The lead agent has three tools: `subagent` (foreground by default, or `background: true`),
`subagent_result` and `subagent_steer`. Several `subagent` calls in one message run in parallel.
You can ask for a number of agents, a model (`provider/model-id`) and an effort level; an
unavailable choice fails instead of falling back.

- **Concurrency** is set in Settings → Pi → Subagents. Five simultaneous background children need
  `maxConcurrent` of at least five. There is no waiting queue, and the lead must not change
  settings or switch execution modes to evade a cap.
- **Files are shared.** Children have separate contexts but one workspace; allocate
  non-overlapping edits or coordinate them. Pi subagents do not get isolated worktrees.
- **Cost.** Children bill their own model calls; the run panel shows per-call and per-run cost.

## Agent types

Definitions are the project's, not the app's. The first definition of a name wins, and a file
replaces a template wholesale:

1. `<projectRoot>/.pi/agents/*.md` — the managed project set, the same for every session on the
   repo, worktree or not.
2. `<cwd>/.pi/agents/*.md` — branch-only extras. They add types and never override the project set.
3. `<projectRoot>/.claude/agents/*.md`
4. `~/.pi/agent/agents/*.md`
5. `~/.claude/agents/*.md`
6. The shipped templates (`general-purpose`, `Explore`, `Plan`).

Frontmatter: `name`, `description`, `tools`, optional `model`, `prompt_mode` (`append` |
`replace`), `mcp: false`. The model defaults to the session model. The shipped templates pin
nothing, because a committed pin would oblige every teammate to have that provider.

**Git practice.** Definitions are project knowledge but also personal workflow, so the rule is:
write them, ignore them, and let the owner decide. `.pi/agents/*` is git-ignored by default, and
**Track** in the Subagents tab's **Agents** view un-ignores one definition for the whole team.
Untracked ones live in the main checkout, which is why the project root is authoritative. A
running session keeps the set it started with.

## Permissions

Child runs inherit the parent session's mode.

| Parent mode | Child behavior |
| --- | --- |
| `full-auto` | full access, no prompts |
| `auto` | prompts only for dangerous shell commands and writes outside the workspace |
| `accept-edits` | prompts for bash; edits outside the project prompt |
| `ask` | prompts for bash / edit / write |
| `plan` | bash / edit / write blocked outright |

Below Full access, a dangerous command or a write outside the workspace always prompts, even
after "Allow for session". A denied request is not executed. Approval cards name the requesting
agent and appear one at a time.

## Claude sessions: the Models view

Delegated Claude agents run on the session's own model, and the view lists every type with the
model it will run on. For a definition the project supplies at
`<projectRoot>/.claude/agents/<Name>.md` you can pin a model or clear the pin.

- A definition does not adjust a built-in (`Explore`, `Plan`, `general-purpose`); it **replaces**
  it, instructions and all. Creating one under a built-in's name is refused, except through the
  built-in row's explicit override.
- While any definition pins a model, the adapter stops forcing the session model, so built-ins
  without a definition go back to Claude Code's own default: an Anthropic id that a third-party
  endpoint refuses. Clearing the pin restores the forcing.

## Where runs appear

The **Subagents** tab in the right panel's lower strip: the run list, a run's child transcript
and per-call table, and **Stop** / **Steer** for a running run. A `subagent` tool card in the
transcript links to its run. The tab lists the active session only; the dashboard carries the
aggregate.

## Out of scope

- Workflow-script orchestration, scheduling and saved workflows.
- Nested subagents (depth stays 1), worktree isolation of child runs, structured-output schemas.
- Exposing the Pi extension's subagents to other harnesses.

## Known limits

- A third-party Pi subagent extension coexists under different tool names; nothing is
  force-disabled. Two delegation tools in the prompt cost tokens and can confuse the model, which
  naming and guidance mitigate.
- The legacy `subagent-notification` handler stays for one release for users of that extension,
  then is deleted. No check enforces the removal.
- Run files grow with the session and nothing prunes them yet.
