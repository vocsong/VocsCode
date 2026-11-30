# Independent verifier and reviewers

Verification re-runs and reviews run on a **different model family** from the builder, so they
don't share its blind spots.

## Pick one

| Builder family | Prefer | Then |
| --- | --- | --- |
| Claude (Anthropic) | Codex (OpenAI) | Pi or Antigravity on Gemini |
| GPT (OpenAI, incl. Codex, Cursor on GPT) | Claude | Gemini |
| Gemini (Antigravity, Pi on Google) | Claude | Codex |
| Other | Claude | Codex |

Options are an installed CLI (`claude`, `codex`, `pi`, `gemini` on PATH) or, inside Vocs Code, a session
on another harness. **No different-family option:** use a fresh agent on your own harness (no shared
context), record `"sameFamily": true` and say so.

Give every reviewer the diff as a file (`git diff <base>...HEAD > <state>/logs/<branch-key>.diff`) and
point the brief at it — read-only reviewers may have no shell to run git.

## Run it

Write the brief to `<state>/logs/` (the state folder from `../vcore/SKILL.md`), run from the slice's
worktree, and keep stdout and stderr in log files there — a reviewer that fails silently looks like
a reviewer that found nothing. Below, `brief.md`, `*.out` and `*.err` stand for absolute paths in
`<state>/logs/`, named after the branch key.

```bash
# Codex — verifier (runs commands; must not edit source) / reviewer (read-only)
codex exec -s workspace-write -C <worktree> --add-dir <state folder> - < brief.md > verify.out 2> verify.err
codex exec -s read-only       -C <worktree> - < brief.md > review.out 2> review.err
# Claude — reviewer (plan mode: reads only) / verifier (may run commands, told not to edit)
claude -p --permission-mode plan < brief.md > review.out 2> review.err
claude -p --allowedTools "Bash,Read,Grep,Glob" < brief.md > verify.out 2> verify.err
# Pi on Gemini — reviewer (read-only tools) / verifier (default tools, told not to edit)
pi -p --provider google --tools read,grep,find,ls < brief.md > review.out 2> review.err
pi -p --provider google < brief.md > verify.out 2> verify.err
```

PowerShell has no `<` redirection; pipe the brief instead, e.g.
`Get-Content brief.md -Raw | codex exec -s workspace-write -C <worktree> - > verify.out 2> verify.err`.
If PowerShell blocks `codex.ps1` (execution policy), call `codex.cmd` (likewise `claude.cmd`, `pi.cmd`).

**When a run fails before working**, read the `.err` log first:
- *model not supported / not found* — the CLI's configured default isn't available to this account;
  pass a model it accepts (`codex exec -m <model>`), probing with a one-line prompt if unsure. Don't
  edit the user's CLI config.
- *not inside a trusted directory* — add `--skip-git-repo-check`, or run from the worktree with `-C`.
- MCP or plugin auth noise in stderr is usually harmless; look for the final error line.

**Sandboxes:** a sandboxed verifier often can't launch GUI or Electron apps (every launch times out
or the target crashes, including suites the change doesn't touch). That layer is **INCONCLUSIVE**
for the verifier, not a failure: the builder runs it outside the sandbox and the verdict records it
as builder-only.

## Builders (write access)

For a `vfeature` builder started by CLI, run in its worktree with the chosen model and thinking:

```bash
codex exec -m <model> -c model_reasoning_effort=<level> -s workspace-write -C <worktree> --add-dir <state folder> - < builder-brief.md > build.out 2> build.err
claude -p --model <model> --effort <level> --permission-mode acceptEdits --allowedTools "Bash,Read,Edit,Write,Grep,Glob" < builder-brief.md > build.out 2> build.err
pi -p --model <model> --thinking <level> < builder-brief.md > build.out 2> build.err
```

Use the harness's own effort levels. If it rejects the configured model or effort, follow
`vfeature`'s preflight hold; don't drop the flag or substitute a level silently.

The builder brief names the spec and slice, the files it owns and must not touch, the seams, the
shared notes file, the state folder's absolute path, and "follow `<absolute path to the v* skills>/vverify/SKILL.md`
§1–3 and stop; the lead runs §4–5". Include the glossary path in the builder's checkout if present
and any newly settled terms. Give absolute paths: a builder running in another worktree can't
resolve `../` paths relative to your skill files.

## Verifier brief

```
You are an independent verifier. Do not edit any source file.
Worktree: <path>. Base: <base> (<sha>). Head: <sha>.
Read the glossary in this checkout if present: <glossary path>. Newly settled terms: <terms>.
Evidence from the builder: <path> — do not trust it; re-run it.
Required layers and commands (from the feature map): <list>.
Safety rules from the repo (never break these): <the overlay's always-hold / never-run list>.
For each command: run it, report exit status and the decisive output lines (counts, skips).
Also check: any required layer missing from the evidence; skipped or uncollected tests.
If a command can't run in your environment, say why and mark it INCONCLUSIVE, not failed.
End with exactly one line: VERDICT: VERIFIED | NOT VERIFIED | INCONCLUSIVE — <reason>.
```

Afterwards run `git status` in the worktree: anything other than test artifacts changed means the
verifier edited files — discard those changes and treat the run as INCONCLUSIVE.
