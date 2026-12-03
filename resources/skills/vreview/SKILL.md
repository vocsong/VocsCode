---
name: vreview
description: Use after verification, or when asked to review a diff, branch or PR. Two fresh reviewers, preferably on a different model family - Standards (repo rules, correctness) and Spec (exactly what was asked) - keep only evidence-backed findings, flag weakened tests by name, add a blast-radius pass for risky diffs, and converge within three rounds.
---

# vreview — judge the diff

Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting.

Apply the overlay rules in `../vcore/SKILL.md` (including `notes/vreview.md`). Verification proved
it works; review judges whether it should land as written.

## 0. Precheck

The diff against the base is non-empty and the tree is clean. Skip anything tooling already
enforces (formatting, lint rules, type errors) — that's not a reviewer's job.

## Reviewers

Start a fresh, read-only reviewer for each axis. Prefer a **different model family** from the
builder, even when the lead and builder use different models. Report their findings separately;
never merge or re-rank them against each other.

**Standards** — the rules files the overlay's `standards.md` lists (or AGENTS.md, CLAUDE.md,
CONTRIBUTING and conventions docs without an overlay), plus correctness bugs.

**Spec** — against what this playbook was asked to deliver:

| Playbook | The spec is |
| --- | --- |
| `vfeature` | the spec section or the plan for this slice |
| `vbugfix` | the symptom and the stated root cause; nothing else changed |
| `vrefactor` | the stated gain, and no behaviour change |
| `vredesign` | the direction the user picked |

No spec available → skip that axis and say so.

## Dispatch and auth

Use **Claude Code / `claude-opus-5-5` / high** for a GPT builder and **Pi /
`openai-codex/gpt-6.2-sol` / high** for a Claude builder. For other builders, prefer Claude Code,
then Pi. The same route can run both axes, but launch two separate processes with separate briefs.

Run the owning CLI from the review worktree using its existing login.
Do not pass a Claude model to a Pi subagent (or a GPT model to a Claude subagent): changing the
model doesn't switch harnesses or make the other CLI's login available. Never copy credentials or
change auth settings to make a review run. These are reviewer routes; verifier and builder dispatch are unchanged.

Save the committed diff (`git diff <base>...HEAD`) and each axis's brief under `<state>/logs/`.
Use absolute paths in the brief and separate stdout/stderr files per axis, round and attempt. In
these examples `brief`, `out` and `err` hold those absolute paths, and `mcp` holds
`<state>/empty-mcp.json`. Claude gets its empty MCP config from that file: Windows PowerShell 5.1
strips the inner quotes from inline JSON passed to `claude.cmd`, which then fails with "Invalid MCP
configuration". Write the file first with this line, which runs unchanged in Bash and PowerShell,
then run only the selected command:

```bash
node -e "require('fs').writeFileSync(process.argv[1], JSON.stringify({ mcpServers: {} }))" "$mcp"
claude -p --model claude-opus-5-5 --effort high --permission-mode plan --tools Read,Grep,Glob --strict-mcp-config --mcp-config "$mcp" --no-session-persistence --output-format stream-json --verbose < "$brief" > "$out" 2> "$err"
pi -p --provider openai-codex --model gpt-6.2-sol --thinking high --no-session --no-extensions --tools read,grep,find,ls --mode json < "$brief" > "$out" 2> "$err"
```

In PowerShell, replace `< "$brief"` by piping `Get-Content -Raw -LiteralPath $brief` into the command;
use `claude.cmd` or `pi.cmd` if script execution policy blocks the npm shim. Keep the same flags
and check the native CLI exit status.

Before running Pi, check `pi --no-extensions --list-models gpt-6.2-sol` for the exact
`openai-codex` / `gpt-6.2-sol` row with thinking enabled; Pi also lists fuzzy matches. After either
run, check native output rather than asking the reviewer what model it used: use the final Pi
assistant `message_end` (require provider `openai-codex`, model `gpt-6.2-sol` and `stopReason: stop`).
For Claude, require a successful `result` (`subtype: success`, `is_error: false`) and check
`message.model` on the final top-level `assistant` record containing response text
(`parent_tool_use_id: null`); it must be `claude-opus-5-5`. Aggregate `modelUsage` is not proof of
which model wrote the review. Treat a reported effort downgrade as a failed route.

For an unavailable CLI, auth error, rejected model or effort, or incomplete output, record the
failed route and the decisive error (redacted). Try the other pinned route once for that axis;
if it shares the builder's family, record `sameFamily: true` in the axis's review notes and disclose the fallback. Don't
silently drop flags or accept a substituted model. Do not advance an incomplete review: require
exit zero, matching model metadata and `REVIEW COMPLETE` at the end of each required axis's final
response text. If neither route completes an axis, report it as **INCONCLUSIVE**, not as having
no findings; hold the PR until that axis completes.

## Brief (both, ~400 words max)

```
Review only; do not edit files. Worktree: <path>. Read the saved diff: <absolute path>.
<Standards: rules files to read> | <Spec: the spec text or path>.
Read the glossary in this checkout if present: <glossary path>. Newly settled terms: <terms>.
Flag terminology drift that changes the outcome or missing glossary updates for settled terms.
Leave glossary edits to the task owner.
Report findings as: severity (blocker/major/minor) · file:line · what is wrong · evidence.
Evidence is required: a command you ran that fails, a quoted rule or spec line it breaks, or a
precise step-by-step code path showing the failure. If you can't run a repro in read-only mode,
give the exact repro steps.
A problem the base branch already has doesn't count unless this diff copies it or newly reaches it.
Findings without evidence, and style preferences with no rule behind them, are dropped.
If you reviewed the diff and found nothing, say "No findings". End a completed review with
REVIEW COMPLETE on its own line. If you couldn't read the required inputs, report what is missing
without the completion line.
```

## Gate integrity — always checked

Scan the diff yourself for anything that weakens a gate: a test deleted, skipped or loosened, an
assertion removed, a timeout raised, a lint or type check suppressed, a retry added around a flaky
check, a coverage rule bypassed, a refactor's characterization pins edited. List each one **by name
to the user** in the report, even if a reviewer accepted it.

## Blast radius — risky diffs

For diffs touching shared contracts, persistence, permissions, concurrency, IPC or anything the
overlay marks high-risk: name the one fact the change's safety rests on ("no caller relies on X
being sync", "old records still parse") and prove it as high as you can:

1. someone said so
2. you read the code
3. you walked the failure step by step and showed it can't reach (listing callers is not this)
4. a test shows it
5. reproduced in the running app

Look where grep stops: library source at the pinned version, timing (microtasks, teardown order),
wire formats and stored data, feature flags, other processes reading the same files. A code graph's
impact analysis helps here when the repo has one. Report the rung reached.

## Rounds and convergence

- Pass when all required axes completed and no blocker or major finding survives → `../vmerge/SKILL.md`.
- For a surviving blocker or major finding, the builder fixes; re-verify (the patch changed) and
  re-review only the axis that flagged it. For an incomplete axis, hold rather than asking the
  builder to change the patch.
- Repro steps a reviewer couldn't run: the lead runs them before accepting the finding; a repro
  that doesn't reproduce drops the finding.
- **From round 2 on, only evidenced blockers and majors block** — a reproduction, a precise failing
  code path, or a quoted rule or spec line the diff breaks. Minors and speculative edge cases go into
  the PR's Notes for later.
- **Scope the round 2+ brief** to the previous round: give the reviewer the prior findings and the
  diff since the last reviewed head, and ask (a) whether each prior finding is fixed and (b) whether
  the fix introduced a regression in the changed hunks. A new issue in code the fix didn't change
  counts only if it's a blocker with a repro; anything else goes into the PR's Notes.
- **After 3 rounds on the same slice, stop and escalate** to the user: the remaining findings, the
  fixes made so far, and your recommendation (merge with notes, or another round).
