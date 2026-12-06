# Independent verifier

Verification re-runs use a **different model family** from the builder where available. For
reviewer selection and launch commands, follow [vreview](../vreview/SKILL.md#dispatch-and-auth).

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

## Run it

Write the brief to `<state>/logs/` (the state folder from `../vcore/SKILL.md`), run from the slice's
worktree, and keep stdout and stderr in log files there. Below, `brief.md`, `*.out` and `*.err`
stand for absolute paths in `<state>/logs/`, named after the branch key.

```bash
# Verifiers run commands but are told not to edit source.
codex exec -s workspace-write -C <worktree> --add-dir <state folder> - < brief.md > verify.out 2> verify.err
claude -p --allowedTools "Bash,Read,Grep,Glob" < brief.md > verify.out 2> verify.err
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

## Designers (read-only)

For parallel architecture proposals, use one of these read-only CLI recipes, not a verifier or
builder command. Diff reviews use the pinned routes in [vreview](../vreview/SKILL.md#dispatch-and-auth).
Claude reads its empty MCP config from a file (inline JSON doesn't survive PowerShell 5.1); the
first line writes it and runs unchanged in Bash and PowerShell:

```bash
node -e "require('fs').writeFileSync(process.argv[1], JSON.stringify({ mcpServers: {} }))" "<state folder>/empty-mcp.json"
codex exec -s read-only -C <worktree> - < brief.md > design.out 2> design.err
claude -p --permission-mode plan --tools Read,Grep,Glob --strict-mcp-config --mcp-config "<state folder>/empty-mcp.json" < brief.md > design.out 2> design.err
pi -p --provider google --no-extensions --tools read,grep,find,ls < brief.md > design.out 2> design.err
```

## Builders (write access)

For a `vfeature` builder started by CLI, run in its worktree with the chosen model and thinking:

```bash
codex exec --json -m <model> -c model_reasoning_effort=<level> -s workspace-write -C <worktree> --add-dir <state folder> - < builder-brief.md > build.out 2> build.err
claude -p --output-format stream-json --verbose --model <model> --effort <level> --permission-mode acceptEdits --allowedTools "Bash,Read,Edit,Write,Grep,Glob" < builder-brief.md > build.out 2> build.err
pi -p --mode json --model <model> --thinking <level> < builder-brief.md > build.out 2> build.err
```

Keep the JSON output flags. They stream events to the log as the builder works; without them Pi's
log stays empty until exit and the builder monitor can't see progress. They also let the monitor
settle a builder that exits without writing its status: only a JSON stream shows whether the last
turn finished, so plain output always settles `failed`.

To resume a previous attempt (`vfeature` re-dispatch), get its provider resume ID with
`builders.mjs resume-id` and pipe the fix brief into the same command with the harness's resume form.
Codex `exec resume` takes no `-s`, `-C` or `--add-dir`: it runs in the launcher's working
directory (the worktree), and the sandbox and the state folder's write access (the cold launch's
`--add-dir`) come from `-c`, so the builder can still write its status file. The state folder sits
in single quotes, a TOML literal string, so a Windows path's backslashes stay as they are. If the
path contains an apostrophe, write it with forward slashes in a TOML basic string instead, as in
`-c "sandbox_workspace_write.writable_roots=[\"C:/Work/O'Brien/.vocs-code/playbooks\"]"`.

```bash
codex exec resume --json -m <model> -c model_reasoning_effort=<level> -c 'sandbox_mode="workspace-write"' -c "sandbox_workspace_write.writable_roots=['<state folder>']" <resume id> - < fix-brief.md > build.out 2> build.err
claude -p --resume <resume id> --output-format stream-json --verbose --model <model> --effort <level> --permission-mode acceptEdits --allowedTools "Bash,Read,Edit,Write,Grep,Glob" < fix-brief.md > build.out 2> build.err
pi -p --mode json --session <resume id> --model <model> --thinking <level> < fix-brief.md > build.out 2> build.err
```

Use the harness's own effort levels. If it rejects the configured model or effort, follow
`vfeature`'s preflight hold; don't drop the flag or substitute a level silently.

The builder brief names the spec and slice, the files it owns and must not touch, the seams, the
shared notes file, the state folder's absolute path, and "follow `<absolute path to the v* skills>/vverify/SKILL.md`
§1–3 and stop; the lead runs §4–5". Include the glossary path in the builder's checkout if present
and any newly settled terms. Give absolute paths: a builder running in another worktree can't
resolve `../` paths relative to your skill files. Add: "Don't write `runs.jsonl`; the lead keeps
the run record."

## Verifier brief

```
You are an independent verifier. Do not edit any source file.
Don't write runs.jsonl; the lead keeps the run record.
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
