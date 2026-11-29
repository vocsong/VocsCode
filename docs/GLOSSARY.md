# Vocs Code glossary

Use these terms in design conversations, specs, tests and reviews. The glossary fixes the meaning
of words, not product behavior. Follow the linked docs for the details and keep exact UI labels
or code identifiers when citing them.

## Product terms

| Preferred term | Meaning | Distinguish from |
| --- | --- | --- |
| **Session** | A Vocs Code unit of work with a conversation and working context. | A **provider resume ID**, which refers to provider-side conversation state. Reopening a session is not proof that the provider resumed its conversation. |
| **Harness** | The agent runtime a session uses, such as Pi or Codex app-server. | A **model** runs through a harness; a **harness adapter** connects that runtime to Vocs Code. |
| **Harness adapter** | Vocs Code code that bridges a harness and translates its native events into the normalized `SessionEvent` stream. | The harness itself, or its native event protocol. |
| **Project folder** | The folder selected as a session's project. | The session's **working directory** (`cwd`), which can point to a separate checkout. |
| **Worktree** | A Git checkout with its own working directory, used to isolate work when needed. | A **branch** is a Git ref; a worktree is a checkout. Don't use “worktree” as a synonym for project folder. |

See [Architecture & Harness Reference](ARCHITECTURE.md) for the session, harness and worktree rules.

## Playbook terms

| Preferred term | Meaning | Distinguish from |
| --- | --- | --- |
| **Spec** | A record of agreed behavior, scope, and how to test it. | The glossary names concepts; it doesn't settle feature scope. |
| **Slice** | An independently reviewable increment of a spec, with its dependencies called out. | A checklist item that only names a technical layer or a file edit. |
| **Feature map** | The [repo overlay's map](../.vocs/playbooks/feature-map.md) of areas to required verification layers and commands. | A feature inventory or a glossary. The map answers how to prove the change. |

## Maintenance

When a task settles a durable distinction, the task owner updates this file in the same change.
Keep definitions short, note confusing alternatives, and link to the source for behavior or
rationale. Leave one-off wording and unresolved decisions in the conversation or spec.
