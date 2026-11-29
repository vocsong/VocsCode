# Mission mode

Mission mode hands one task to a small team of sessions: a **Lead** that plans, coordinates and checks, and up to
three **Builders** that implement. You talk to the Lead; it talks to the Builders. When it is done, the Lead leaves a
pull request for you to review.

## Turning it on

- **New Session:** switch **Mission** on beside Permissions. Permissions lock to *Lead: Plan · Builders: Auto*, the
  worktree switch turns on (git folders), and a task is required.
- **Composer:** switch **Mission** on after the permission pill, or start the message with `/mission <task>`.
  - In an empty session, that session becomes the Lead.
  - In a session with history, your message starts a **new** Lead that carries the conversation as context; the
    original session is left as it was.
- Mission mode needs a harness that can lead: Claude Agent SDK, Codex (app-server), Pi or the native loop. Builders can
  also run on ACP agents. Codex exec, Cursor and Google Antigravity cannot take part.

## What happens

1. The Lead works out the objective and asks you **only at real forks, one question at a time**. There is no
   plan-approval step; the plan appears in the Lead's transcript and you can steer or stop at any time.
2. The Lead starts Builders. A Builder shares the Lead's worktree unless the Lead gives it its own (for overlapping
   work). Builders appear nested under the Lead in the sidebar with a status dot: working, waiting on the Lead, done,
   failed or stopped. See [Folding a mission in the sidebar](#folding-a-mission-in-the-sidebar).
3. Builders implement, test and verify before reporting done, and ask the Lead instead of guessing. A Builder with its
   own worktree merges the Lead's branch into its own, resolves conflicts and tests there, then lands on the Lead's
   branch with a fast-forward the app runs one at a time.
4. The Lead checks each Builder's work and sends unfinished work back. After three failed checks on one task it must
   ask you.
5. The Lead finishes with a report (Task / Done / Decisions / Files / Verification / PR / Notes). If the repository
   has [checks](#repository-checks), the app runs them first and stops here when a required one fails. The app pushes
   the mission branch once and opens a PR into the branch the mission started from, with the report as its description.
   Without a remote or a signed-in `gh`, the mission ends on a local branch. The app never force-pushes and never merges.

While the PR is open, a message to the Lead resumes work on the same branch and PR. When the PR is merged or closed the
mission ends and its worktrees and branches are cleaned up; work that never reached the Lead's branch is kept and listed.

## Folding a mission in the sidebar

A Lead with Builders (or a Reviewer) under it has a chevron at the start of its row; the row's right-click menu offers
**Collapse Builders** / **Expand Builders** too. Folded, the Lead's row stands alone and shows how many sessions it
holds, plus one dot for the most urgent thing it hides: red for a Builder awaiting approval, blue for one running, the
accent color for one that finished since you last looked (its tooltip lists them). The fold works the same in the
Projects and Recent layouts and in the Archived list, is kept per Lead in settings (`collapsedMissions`) across
restarts, and every mission starts expanded. Ctrl+Arrow skips folded Builders. A folded Builder you open from
elsewhere (the activity tray, search, Mission Control, a notification) or show in a split pane stays listed under its
Lead while it is open, without unfolding the rest. In Zen the folded Lead's rail marker turns red while a Builder it
hides awaits approval.

| Projects, expanded | Projects, folded | Recent, folded |
| --- | --- | --- |
| ![A Lead row with its Builder nested beneath it](images/mission-collapse-projects-expanded.png) | ![The same Lead folded, with a count of 1 and a dot for an unseen Builder](images/mission-collapse-projects-collapsed.png) | ![The folded Lead in the Recent view](images/mission-collapse-recent-collapsed.png) |

## Permissions

- The Lead always runs in **Plan**: it reads, plans and uses the Mission tools, and never edits files.
- Builders use the tier set in **Settings → Session defaults → Mission mode** (Auto by default). A Builder's permission
  request goes to the Lead first. The Lead may approve requests that stay inside the mission's folders. These always
  reach **you**, with the Lead's recommendation on the card: anything outside the mission's folders, any push or
  publish, elevation (`sudo` and the like), downloads piped into a shell, and MCP tools the app cannot vouch for.
  The Lead can always deny.
- Turning Mission mode on authorizes the one normal push of the mission branch that opens the PR (and later pushes to
  that branch for follow-ups). Nothing else publishes without you.

## Status, stop and restart

The strip at the top of the Lead shows the mission's state, how many Builders are running, the branches and the PR
link, with **Stop** and **Resume**. If the app closes mid-mission, the mission shows **Interrupted**; nothing resumes
until you click Resume, which tells the Lead where each Builder stopped.

## Repository checks

A repository can tell the app which checks must pass before a mission's PR opens: commit
`.github/vocs-code-policy.json` to the base branch, for example:

```json
{ "version": 1, "checks": [{ "id": "typecheck", "run": "npm run typecheck" }, { "id": "unit", "run": "npm test" }] }
```

When the mission finishes, the **app itself** (not an agent) runs those checks on the mission branch's
latest commit and opens the PR only if every required one passes; otherwise the Lead gets the failures
and sends the work back. The Lead can also run them earlier. The checks see your system and path
variables but none of the app's API keys or tokens. The policy is read as it was when the mission
started, so nothing a mission changes can loosen it. Format and rules:
[ASSIGNMENTS.md](ASSIGNMENTS.md#repository-checks).

## Issue→PR missions

An Issue→PR Assignment (started from Mission Control's **New assignment** form) runs the
same Lead and Builders with three differences: finishing first asks an independent **Reviewer** (a
read-only session nested under the Lead) to review the change against the request; the repository's
required checks then run on exactly the approved commit; and the PR opens as a **draft**, which the
app marks ready for your review once GitHub's required CI checks pass (a CI failure goes back to the
Lead). If the Reviewer asks for changes, the Lead reworks and finishes again; after three such rounds
it asks you.
An investigation variant changes no code and ends with findings instead of a PR. See
[ASSIGNMENTS.md](ASSIGNMENTS.md#issuepr-preset).

## Assignments

Each mission is also recorded as an **Assignment**: what you asked, where, and how it ended (merged,
closed, finished locally or stopped), with a short audit trail. The Assignment stays after the Lead
session is deleted. **Mission Control**, at the top of the sidebar (the flag at the top of the rail in Zen),
lists them by who has to act next, with a count of the ones that need you; see [ASSIGNMENTS.md](ASSIGNMENTS.md).

## Settings and instructions

- **Settings → Session defaults → Mission mode:** the Builders' harness (or *Same as Lead*), model, effort and
  permission tier.
- **Settings → Instructions → Mission Lead / Mission Builder:** text added to the built-in role prompts. Mission rules
  always come last and win over project instructions (for example a repository rule that says to merge PRs).

Design and invariants: [ARCHITECTURE.md](ARCHITECTURE.md#mission-mode).
