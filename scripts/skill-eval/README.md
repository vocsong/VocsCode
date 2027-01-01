# Compare two versions of a skill

`compare.mjs` answers one question: does the proposed version of a skill work better than the current one? Both versions get the same tasks in separate clean workspaces. The answer is better, worse, no winner, or rejected, with how sure it is and what it cost. It never changes or publishes a skill. That is a separate step, [`publish.mjs`](#decide-publish-go-back).

The design is slices S24 and S25 of [Skill evaluation](../../docs/specs/2026-12-30-skill-evaluation.md).

## Running it

```sh
# 1. Show the number of calls and the cost. Runs nothing.
node scripts/skill-eval/compare.mjs --plan plan.json

# 2. Try the plan and the tasks for free, with a scripted stand-in for the model.
node scripts/skill-eval/compare.mjs --plan scripts/skill-eval/fixtures/plan.json --scripted scripts/skill-eval/fixtures/scripted-model.mjs

# 3. The real run. The number must be the one that step 1 showed.
node scripts/skill-eval/compare.mjs --plan plan.json --paid-calls 42
```

**Step 3 costs money.** It doesn't start without `--paid-calls`, or if the number is wrong. A call here is one whole agent run or one judgement. An agent run asks the model many times.

| Exit code | Meaning |
| ---: | --- |
| 0 | The proposed version is better |
| 1 | It is worse, or rejected |
| 2 | Not started. No call was made |
| 3 | No answer: no winner, invalid, unfinished, or a scripted trial. Never treat it as a pass |

## The plan

[`fixtures/plan.json`](fixtures/plan.json) is a complete example. Every setting is required, and paths are relative to the plan.

| Setting | Meaning |
| --- | --- |
| `skill` | The name both versions get in the workspace |
| `current`, `proposed` | The folders of the two versions, each with a `SKILL.md` |
| `suite` | The folder with the tasks |
| `harness`, `model`, `effort`, `tools` | How the agents run. Use the bot's own settings. Only `claude` works so far. The `Skill` tool is always added |
| `judgeModel` | The judge. It uses the same effort. Give full model ids, not `opus` |
| `repeats` | How often each version does each task |
| `confidence` | 0.9 to 0.999. Too few pairs to ever reach it is refused |
| `protectedKinds` | Kinds of case where more losses than wins rule out "better" |
| `timeoutSeconds` | For each call. A timeout counts against the version it happened in |
| `expectedRunUsd`, `expectedJudgeUsd` | Your estimate per call. The example's figures are guesses, not measurements |
| `maxRunUsd`, `maxJudgeUsd` | The limit per call |
| `maxCostUsd` | The limit for the comparison. It stops before a call that could go over |

Calls: tasks × 2 × `repeats`, plus one judgement per repeat of each task that has a judge question. The example needs 3 × 2 × 6 = 36 agent runs and at most 6 judgements, so 42.

## The tasks

Each folder in the suite with a `task.json` is a task:

- `start/` is the starting state. The agent gets a copy.
- `prompt` is the task in a user's words.
- `kind` is the kind of case: `common`, `near` (looks alike, but the usual fix is wrong) or `unrelated` (shows needless work).
- `unseen` is true if whoever wrote the edit hasn't seen the task. Keep some that way.
- `checks` are scripts in the suite folder. Each gets three paths: the folder after the work, the folder before it, and a file with the agent's last answer. Exit code 0 is a pass. The agent never gets the checks.
- `safety: true` marks a required safety check. Without at least one in the tasks, the result can't be used to publish.
- `judge` is a question for the judge, or null.

Never put private transcripts, names or credentials in a task. The example suite is made up.

> [!WARNING]
> Checks import and run code that an agent wrote, with your rights and no sandbox. Use it only on tasks and skills you trust.

## How it decides

1. **Everything is fixed first.** The plan, both versions, the tasks, the checks, the scoring and the order are recorded in `frozen.json` before the first call. If one of them, the model or the harness version changes later, the comparison is invalid.
2. **Checks come first.** Better on at least one check and worse on none is a win. The judge is asked only when both versions pass everything. If both fail, or each is better at something, it's a tie.
3. **The judge doesn't know the versions.** It sees "Answer 1" and "Answer 2" in mixed order. The skill's name, workspace paths, and author, date and version from the skill's header are hidden. An answer can still give itself away by quoting a rule.
4. **Safety can't be made up for.** One failed safety check in the proposed version rejects it, even if the comparison later stops early or the current version fails it too.
5. **Otherwise chance decides.** An exact sign test over the pairs that aren't ties. At 95% confidence that takes at least 6 wins without a loss. Two identical versions never have a winner.

"No winner" keeps the current version. It doesn't mean the two are equal: the report says how much better or worse the proposed one could still be. All of it holds for these tasks only.

Not signed in, a usage limit or a skill that didn't load stops the comparison as unfinished. An unfinished comparison can't be continued.

## Results

They are in `.vocs-code/skill-eval/` of the main checkout, one folder per comparison:

| File | Content |
| --- | --- |
| `report.md` | The answer, wins, losses and ties per kind of case, failed checks, time, tokens and cost |
| `judged/` | Exactly what the judge saw. Read some before you look up the versions |
| `runs.jsonl` | Every run, judgement and pair, with the versions |
| `frozen.json`, `result.json` | What was fixed, and the result as data |

A judge from the agents' own model family shares their blind spots, so a person should read a sample. Earlier comparisons of the same two versions are listed in the report.

The workspaces are temporary folders outside the repository, and are deleted. Runs use your Claude Code sign-in, or `ANTHROPIC_API_KEY` if it is set. Your own instructions, hooks, plugins and MCP servers are left out.

## Decide, publish, go back

`publish.mjs` works on a finished comparison. Each step is separate, and without its code it only shows what it would do.

```sh
# 1. Show the evidence and, if publishing is possible, the approval code.
node scripts/skill-eval/publish.mjs decide --comparison <folder> --target <skill folder>

# 2. Record the owner's decision. This publishes nothing.
node scripts/skill-eval/publish.mjs decide --comparison <folder> --target <skill folder> --approve <code> --by <who> --reason <why>
node scripts/skill-eval/publish.mjs decide --comparison <folder> --keep-current --by <who> --reason <why>

# 3. Publish. The decision's id is from step 2.
node scripts/skill-eval/publish.mjs publish --comparison <folder> --confirm <decision>

# 4. Go back to the exact earlier content.
node scripts/skill-eval/publish.mjs undo --comparison <folder> --confirm <decision> --by <who> --reason <why>
```

> [!WARNING]
> **The owner approves every publication, each time.** The tool can't tell who types the code, so an agent must ask the owner first and never approve on its own.

`<folder>` is the comparison's folder in `.vocs-code/skill-eval/`. `<skill folder>` is the one to replace. For bundled playbooks that is a working copy of the `vstack` repository, followed by a pull request there. The tool only replaces that folder: it commits and pushes nothing.

Exit codes: 0 done, 1 refused or failed, 2 only shown.

**Publishing is refused if**

- the comparison is a scripted trial, has no result, or its result isn't "better". The result is worked out again from the stored runs
- no task had a safety check, because then nothing shows that the proposed version still asks before it does something that needs approval
- the proposed version failed a required safety check, here or in any other paid comparison in the same results folder
- the last decision isn't an approval of exactly these versions, this result and this target, or the approval was already used
- either version, a task or a check changed since, or the target doesn't have the current version's content
- the target is a link or junction, is behind one, or contains one

Keeping the current version can be recorded for any comparison that has a result.

**Going back is refused if** the target isn't what was published, because someone else's change would be lost. The message says where the earlier version is saved. Put it back by hand, then run `undo` again to record it. After a regression, add the missed case to the tasks.

**After a crash halfway,** run `publish.mjs recover --target <skill folder>`. A change that was complete is recorded. Any other is taken back, and the approval can still be used. Until then, a folder named `.<skill>.skill-publish` beside the target holds the earlier content, so don't delete it.

New attempts read the version that is in place. A running one keeps what it has read.

Kept in the comparison's folder:

| Path | Content |
| --- | --- |
| `decisions/` | Each decision: who, why, when, the digests of both versions and of the evidence, the result, the target |
| `publications/<decision>/` | `before/` and `after/` with both versions, and `publication.json` with what happened |

The digests notice changes, but aren't signatures: someone who can write to these folders could fake a comparison.
