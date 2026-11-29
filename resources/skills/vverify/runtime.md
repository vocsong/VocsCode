# L2 runtime proof

Prove the change on the surface it touches: the running app, the CLI, the API. Wrong surface or
inconclusive is not a pass.

## Scripted first

- Prefer an automated run (an E2E suite or script). A new user-visible flow gets a new suite in the
  same PR.
- One-off manual driving (CDP, computer use, browser tools) counts only when a suite isn't sensible,
  and is labelled **manual** in the evidence.
- Fixed sleeps are not waits: wait for a condition (an element, a log line, a file).

## Before you drive

- **Doctor:** check the instance is worth driving — it built, it started, it shows the expected
  first screen. A broken start is INCONCLUSIVE, not a product failure.
- **Fresh build:** if the suite runs a built artifact, build first; a stale build proves old code.
- **Isolation:** never drive an instance you didn't start — not the user's running app, not a shared
  dev server. Use isolated profiles, temp homes and data directories.
- **Never the real thing when the map forbids it:** live trading, payments, production data,
  deploys. The feature map names the stand-in (simulator, fixture server) that counts as L2.

## While you drive

- Prove every entry point the change affects (menu, shortcut, command, context menu, deep link) —
  one convenient path is not the feature.
- For a dry-run or safe mode, show what it actually skipped.
- Keep evidence: commands, results, screenshots for UI, log excerpts.

## After

- Stop what you started by its process id or handle, never by process name.
- Keep evidence somewhere that survives worktree cleanup (the state folder).
