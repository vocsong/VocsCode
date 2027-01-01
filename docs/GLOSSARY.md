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
| **Harness integration type** | How Vocs Code connects to the agent in New Session: **SDK**, **CLI / RPC**, **ACP** (Agent Client Protocol), or **Built-in**. | A product name, sign-in status, or ACP preset. For example, DeepSeek Harness is a preset under ACP Agent. |
| **Harness readiness** | The **Install → Sign in → Models** check every New Session harness choice gets, shown as one card status (**Ready**, **Needs install**, **Needs sign-in**, …) with at most one next action. New Session and Settings → Harnesses share it. See [Onboarding](ONBOARDING.md#setup-steps-in-new-session-and-settings). | Not paid model access or quota: **Ready** means no setup step is known to be missing. An unconfirmed sign-in is never **Ready**. |
| **Pi runtime** | The way a Pi chat runs: **Pi CLI (RPC)** or the opt-in **Pi SDK**. Both choices use the `pi` harness. | A runtime choice is not a separate harness or Pi profile. |
| **Pi profile** | Pi's agent directory and the credentials, models, and settings Pi manages there. | The Pi installation (CLI and SDK), or the Vocs Code session and its working directory. |
| **Cursor SDK account sign-in** | Desktop browser sign-in that lets the bundled Cursor SDK save an expiring API key. See [Onboarding](ONBOARDING.md#subscription-and-api-routes). | Not a Cursor CLI login, a manually configured API key, or proof of subscription entitlement. |
| **Project folder** | The folder selected as a session's project. | The session's **working directory** (`cwd`), which can point to a separate checkout. |
| **Worktree** | A Git checkout with its own working directory, used to isolate work when needed. | A **branch** is a Git ref; a worktree is a checkout. Don't use “worktree” as a synonym for project folder. |
| **Writer lease** | A canonical realpath lock (`src/main/worktree-leases.ts`) on a session's working directory (`cwd`). Multiple read-only (Plan) sessions may coexist, while a second active writer is gated unless explicitly overridden. | Not a Git worktree lock (`git worktree lock`) or an Engine Session controller lock. |
| **In-app banner** | A temporary notification in the bottom-right of the Vocs Code window; selecting it opens the session. | A native desktop banner is shown by the operating system and controlled separately by **Desktop notifications**. |
| **Microphone input** | The device Vocs Code records from on the desktop, chosen in **Sound**. | The **dictation engine** in **Voice** transcribes the recording; it does not choose the device. See [Settings](SETTINGS.md#find-the-right-page). |

See [Architecture & Harness Reference](ARCHITECTURE.md) for the harness rules.

## Conversation and execution

| Preferred term | Meaning | Distinguish from |
| --- | --- | --- |
| **Turn** | One unit of harness execution in a session, including the replies and tool activity it produces. | A single message, the whole session, or a queued follow-up that hasn't started. |
| **Routine** | A scheduled prompt that fires into a session. | A queued follow-up, which waits for the active turn rather than a scheduled time. |
| **Transcript** | The recorded conversation and activity Vocs Code shows for a session. | The model's current context, which need not contain everything in the transcript. |
| **Visual card** | A ```` ```mermaid ````, ```` ```chart ```` or ```` ```html-preview ```` block in rendered Markdown, drawn as a labelled figure with **Code** and **Expand**. The built-in app prompt teaches every harness to write them. | A tool call or tool card: a visual card is plain Markdown the reply contains. Plain ```` ```html ```` is a code sample, not a preview. |
| **Image strip** | Thumbnails of the pictures an agent opened or wrote in one stretch of work, shown under its **Worked** header even while the steps are collapsed. It reads the files as they are now, and marks one that changed after the step. | An **image grid**: Markdown images a reply writes on adjacent lines, drawn side by side with captions. |
| **Merge request card** | A nonblocking transcript suggestion to merge a GitHub PR at a reviewed head and base using an allowed squash or merge commit. The `request_pr_merge` tool or a **merge handoff reply** can produce the same [card](specs/2026-12-15-inline-merge-requests.md), labelled **Pull request handoff** for screen readers. | Not a permission grant, a pending question or proof that a PR merged. |
| **Merge handoff reply** | A completed Cursor or Codex exec reply ending with the structured `Merge handoff:`, `Summary:` and `Why you:` lines. | The reply suggests a **merge request card**. It isn't the card itself or a **text handoff** to another conversation. |
| **Merged PR** | A pull request merged into any branch; this is what “shipped” means in Pull requests analytics. The analytics cover PRs you authored (as the GitHub CLI account) in project repos and their fork parents. | Reaching a release branch or tag is not required. |
| **Merge readiness** | The GitHub-reported state of the PR's merge requirements for the observed head commit. | **CI status** summarizes reported checks; passing checks alone don't prove reviews or other merge requirements are satisfied. |
| **Text handoff** | Bounded conversation text supplied to a fresh harness conversation when continuing a fork or an import. | The full displayed transcript or a provider-native resume. Seeing earlier messages doesn't prove the provider resumed them. |
| **Context window** | The token capacity available to the model for the current conversation. | **Context usage** is how much is currently occupied; cumulative token usage and spend measure work over time. |
| **Unavailable spend** | The active harness supplies token counts alone and the session has no recorded dollar cost. | Recorded spend can include earlier harnesses. Account billing can include additional charges. |
| **Compaction** | Reducing what the harness carries in model context, typically by summarizing earlier material. | Clearing the displayed transcript or rewinding the conversation. |
| **Context observer** | The read-only Pi extension (`resources/pi/vocs-code-context.ts`) that measures the logical request of each model call in a Pi SDK session, as far as its place in Pi's extension chain lets it see, when context tracing is on. It never changes a request. | A record of what the provider actually received, a context optimizer, or anything that observes Pi CLI or other harnesses. |
| **Context trace record** | A metadata-only line in a session's context trace: an inference record per model call (sizes by category, token numbers, status, warnings) or a compaction record per compaction. Only inference records count model calls: a compaction record stands for one compaction, even when its summary took several calls, and its token totals are the aggregate. Per-category numbers are estimates; totals come from the provider where it reports them. | The prompt, transcript or provider payload itself. A record never holds content, paths or credentials. |
| **Behaviour digest** | A context benchmark run's digest of its record and trace records with timing, run identity and provenance (commit, tool-set and environment references) removed, so two runs that behaved the same share it, even on another commit. The measured bytes include the lengths of the workspace and SDK install paths, so digests compare only between runs where both match. | A checksum of the output files, or proof that the outcome was correct. |
| **Session fork** | A new Vocs Code session that carries conversation history from a source session. | Resuming the same provider conversation, importing history from outside Vocs Code, or just creating a Git branch. A fork doesn't inherit the source session's spend. |
| **Steer** | Send a directive intended to redirect active work; how it takes effect depends on the harness. | **Queue**, which schedules a follow-up without interrupting the active turn. |
| **Ongoing harness activity** | Background work reported by the harness, such as a subagent still running after the parent turn ends. | The parent turn's status or OS processes observed by the desktop. An idle turn doesn't prove all work stopped. |
| **Builder activity** | A running playbook Builder attributed to its Lead session and published by the app as ongoing work of kind `builder`. | Ongoing harness activity, which the harness itself reports. |

See [Architecture & Harness Reference](ARCHITECTURE.md) and [the import notes](INSTALL.md#import-claude-code-and-codex-chats).

## Delegated work

| Preferred term | Meaning | Distinguish from |
| --- | --- | --- |
| **Subagent** | An agent run delegated by a parent session through its harness. | The parent session itself. A subagent can also do read-only work, such as review. |
| **Vocs Bots** | Named teammates above sessions. You talk to a bot; it runs the sessions and worktrees the work needs and cleans up after them. See the [spec](specs/2026-12-26-bots-as-teammates.md). | **Vox Bot**, the in-app assistant that operates the app itself. |
| **Bot** | One persona for an area of work: its name, role, harness, model, projects, memory and one conversation. | A running process, or a security boundary: every bot has your account's access. |
| **Bot job** | One outcome a bot is responsible for, in one project. It owns one worktree and branch and one or more sessions, and ends when the app has cleaned them up. | A turn, or a session you started yourself. |
| **Review of a job** | Fresh, read-only sessions each read one commit of a bot job in a copy of their own and report: **Standards** looks for defects and broken project rules, **Spec** checks the user's criteria. It is advice. | **Independent verification**, which runs the required checks again, and a second session the bot adds to a job. |
| **Investigation** | A fresh, read-only session that answers one question about one disputed or unclear review finding: is it real, was it there before, or is it only the computer? It runs nothing, and its answer is an opinion shown beside both sides. | A **review of a job**, a repair, or a vote: the described test, the project's rules or the user decide. |
| **Automatic review** | A review of a job that starts when its builder hands over a commit, because you switched it on for the project or that job after seeing what it costs and who gets the code. | A merge permission, or a review the bot or builder arranges itself. |
| **Pause review** | On a job's card: the reviewer at work finishes, then nothing of that review starts or is sent until **Continue review**, also after a restart. The job isn't merged by itself meanwhile. | **Stop review**, which ends it for good. |
| **Merges in order** | The switch in **Settings → General** that has bot jobs for the same branch merge one after the other, in the order they asked. Each merge is saved before GitHub gets it. In code, the **merge queue**. | A permission to merge, or GitHub's own **merge queue**, whose branches the app still refuses. |
| **Stop all automation** | The switch in **Settings → General** that stops everything Vocs Code starts by itself: reviews, repairs, bots' own work, merges, local branch updates and routines. It holds over restarts until you allow it again. | Stopping a turn or goal that is already running, or changing any other switch. |
| **What holds this change** | On a bot job's card: engine outcome, develop checklist, hosted CI and people's decisions side by side, and who can act on what is open. It only reads. | The **develop decision** in it, which is about this app's rules for `develop` and is not permission to merge. |
| **Check-in** | A read-only turn the app gives a bot when you come back and something changed. It can suggest one thing or ask on a decision card. | An **update**, which tells a bot about a job it already owns. |
| **Decision card** | A bot's question that waits above the message box while the bot goes on. An answer allows exactly what the chosen option says. | A **merge card** or permission prompt, which no answer replaces, or a harness's own question tool, which holds up the turn. |
| **Paused job** | A bot job a model's usage limit stopped. It continues by itself after the reset, unless you choose **Don't continue**. In code, ask `isPaused`. | A job you stopped, a queued job, or a paused routine. |
| **Restore point** | A dropped job's commits and uncommitted files, kept in the repository for 30 days. | A backup of ignored files such as `node_modules`, which are not kept. |
| **Leftovers** | Worktrees and landed branches no session or job accounts for, listed with what each still holds. | **Housekeep**, which archives old sessions. |
| **Own review** | A **Review this change…** the user starts in an ordinary session: for its change, one commit, or files fixed by content, also in a folder without Git. One round, never a repair by itself. | A **review of a job**, which can send findings to the job's builder and check again. |
| **Builder session** | The job session that owns the implementation and receives review repairs (planned, see the [native review spec](specs/2026-12-30-native-review.md)). | A playbook **Builder**, or whichever of the job's sessions is listed first. |
| **Candidate** | One committed revision handed over for review. | The branch, which can move on, or uncommitted edits. |
| **Base refresh** | Bringing proof up to date after the target branch moved while the patch stayed the same (planned). | A repair round, which changes the patch. |
| **Vox Bot** | The in-app assistant, formerly called Vesta. | **Voxy**, the owner's external Dot; `Vesta` can still appear in code and settings keys. |

## Vocs Engine

| Preferred term | Meaning | Distinguish from |
| --- | --- | --- |
| **Vocs Engine** | The opt-in headless runtime that owns the durable record of Engine Sessions and supervises their execution. See the [Vocs Engine spec](specs/2026-12-06-vocs-engine.md). | A harness or a model loop: the engine runs existing harness adapters. Not the desktop app, which keeps owning its own sessions. |
| **Engine Session** | A Session whose identity, events and lifecycle the Vocs Engine owns. It is a **Bot Session** (a persistent conversation with no direct repository access) or a **Job Session** (one repository-scoped piece of work). | A desktop **Session**, which the Electron app owns and the engine never opens. A **Bot job** is the Vocs Bots request; a Job Session is where the engine runs one. |
| **Foreground chat** | An owner-operated Engine Session that requires terminal confirmation for each text turn and holds the engine lock. | A mailbox service, a Bot Session or a delegated job. |
| **Route binding** | The execution choice fixed at Session creation: offline Pi, or a subscription route with a specific profile, model, workspace and text-only policy. | A credential or proof of subscription availability. The offline Pi route never upgrades to a subscription. |
| **Session controller** | The one client currently allowed to submit turns to or stop an Engine Session. Each takeover raises the **controller generation**, and an older generation can no longer write. | The remote controller's **Controller ID** in [Control MCP](CONTROL-MCP.md), which names an OAuth client. Approving is a separate permission from controlling. |
| **Attempt** | One admitted turn's execution in an Engine Session, from admission to an observed outcome. | An attempt of a **Bot job**, which is a whole retry of the job. |
| **Runner** | The part of the Vocs Engine that starts, watches and stops a worker on a target machine. | A test runner, or the Vocs Bots runner registry. |
| **Worker** | The supervised child process in which a harness adapter runs for an Engine Session. | A **Builder** or a **Subagent**, which are agents doing delegated work. |
| **Intent ID and receipt** | The client's retry key for one request, and the engine's stored answer to it. Repeating the same request returns the same receipt and never runs the work twice. | The same idea as Control MCP's intent key and execution receipt, kept in a separate store. A receipt records admission, not completion. |

## Remote access and project knowledge

| Preferred term | Meaning | Distinguish from |
| --- | --- | --- |
| **Relay connection** | The desktop's optional outbound connection to the Vocs relay: registration, the host socket and the analytics upload. | An execution grant. Being connected lets nothing act on the computer by itself; **External MCP control** grants do. |
| **Connect with Vocs** | The only way to register a computer: the owner signs in and adds it, and the desktop receives its own device credential. | **Pairing**, which authorized a browser rather than registering a computer. |
| **MCP control** | The Settings page that holds the relay connection, External MCP control and local discovery. | **External MCP control** itself; the page name doesn't grant anything. |
| **External MCP control** | Owner grants that let MCP clients such as Dots and Muse act on chosen projects through the relay. | The relay connection, which carries the requests but authorizes none of them. |
| **Pairing** (legacy) | How desktops up to v0.14.0 authorized a specific browser device for remote access. Retired on the desktop; the relay keeps the routes for those releases. | **Connect with Vocs** registers a computer; **sign-in** establishes account identity. Neither authorizes a browser to act on it. |
| **Offline transcript mirror** (legacy) | An opt-in encrypted copy of transcript snapshots that desktops up to v0.14.0 uploaded for paired browsers. Retired with pairing, along with **view-only mode**. | A live connection. A mirror was never proof the desktop is reachable. |
| **Session history** | Searchable records of what happened in past project sessions. | The **project wiki**, which records project claims, decisions and invariants with provenance and review status. A history hit or recalled passive memory note isn't current guidance. |
| **Knowledge draft** | A proposed lesson awaiting review. | A current wiki page. Accepting a draft makes it current; publishing to `docs/wiki/` is separate. |

See [Relay connection](RELAY.md), [MCP control](CONTROL-MCP.md), the [remote access record](REMOTE-ACCESS.md) and [Project knowledge](MEMORY.md).

## Playbook terms

| Preferred term | Meaning | Distinguish from |
| --- | --- | --- |
| **Spec** | A record of agreed behavior, scope, and how to test it. | The glossary names concepts; it doesn't settle feature scope. |
| **Slice** | An independently reviewable increment of a spec, with its dependencies called out. | A checklist item that only names a technical layer or a file edit isn't a Slice. |
| **Builder** | A headless or subagent worker that implements one Slice or a small feature's plan in its own worktree for a playbook Lead. | The Lead coordinates the work; verifiers and reviewers check it. |
| **Lead** | The session running a v* playbook; in `vfeature` it plans the work, dispatches Builders and owns verdicts. | A Builder implements the work rather than coordinating the run. |
| **Unreported Builder** | A Builder whose harness exited 0 after finishing its last turn but never wrote its own final status; `builders.mjs` records it as `unreported` (see `vfeature/SKILL.md` Builder status JSON in `vstack`). | `done`, which only the Builder can report; the Lead reads the last message, then verifies or re-dispatches. Not `failed`, which means a failing or unfinished exit. |
| **Feature map** | The [repo overlay's map](../.vstack/feature-map.md) of areas to required verification layers and commands. | A feature inventory or a glossary. The map answers how to prove the change. |
| **Repo overlay** | The repo-specific instructions and verification policy in [`.vstack/`](../.vstack/) for applying bundled skills. | The always-on rules in `AGENTS.md` apply even when no skill loads. |
| **Check plan** | The [list of required and optional checks](TESTING.md#playbook-verification-tools) for a pinned base and candidate. | Selection is not evidence. |
| **Readiness** | A [report](VERIFICATION-RECORDS.md#replay-and-readiness) on whether proof and review still apply to the observed PR head. | Not GitHub merge readiness or permission to merge. |
| **Integrated acceptance** | A [spec-wide check](TESTING.md#offline-integrated-acceptance) of how the Slices work together. | Not each Slice's verification. |
| **Merged vs accepted** | Merged records that a Slice landed; accepted means integrated acceptance has a recorded pass. | A merge, or a rollout gate (see `vfeature/SKILL.md` in `vstack`), is not an acceptance pass. |
| **Report tight** | The fixed [final task report and PR format](../AGENTS.md#report-tight), shared across tasks with or without skills. | Intermediate skill outputs feed the final report; they aren't additional final reports. |

## Maintenance

When a task settles a durable distinction, the task owner updates this file in the same change.
Keep definitions short, note confusing alternatives, and link to the source for behavior or
rationale. Leave one-off wording and unresolved decisions in the conversation or spec.
