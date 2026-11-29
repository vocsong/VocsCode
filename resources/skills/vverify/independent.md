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

Check what is installed (`claude`, `codex`, `pi`, `gemini` on PATH). Inside Vocs Code the same CLIs
are usually available; an app-level route may replace this later.

**None available:** use a fresh subagent on your own harness (no shared context), and record
`"sameFamily": true` in the verdict and say so in the report.

## Run it

Write the brief to a temp file and pipe it in (avoids shell-quoting limits). Run from the slice's
worktree.

```bash
# Codex, as verifier (needs to run tests, so workspace-write; it must not edit source)
codex exec -s workspace-write -C <worktree> - < brief.md
# Codex, as reviewer (read-only)
codex exec -s read-only -C <worktree> - < brief.md
# Claude (plan mode = no edits)
claude -p --permission-mode plan < brief.md
# Pi on Gemini
pi -p --provider google < brief.md
```

## Verifier brief

```
You are an independent verifier. Do not edit any source file.
Repo worktree: <path>. Base: <base>. Branch: <branch>.
Read the glossary in this checkout if present: <glossary path>. Newly settled terms: <terms>.
Evidence file from the builder: <path to evidence md> — do not trust it; re-run it.
Required layers and commands (from the feature map): <list>.
For each command: run it, report exit status and the decisive output lines.
Also check: any required layer missing from the evidence; any skipped/filtered tests.
End with exactly one line: VERDICT: VERIFIED | NOT VERIFIED | INCONCLUSIVE — <reason>.
```

Afterwards run `git status` in the worktree: anything other than test artifacts changed means the
verifier edited files — discard those changes and treat the run as INCONCLUSIVE.
