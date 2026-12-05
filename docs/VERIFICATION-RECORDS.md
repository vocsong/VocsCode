# Portable verification records

Schema, commands and exit codes: the header of [`verify-evidence.mjs`](../scripts/verify-evidence.mjs);
worked example: `tests/verify-evidence.test.ts`.

- A match is a freshness and completeness check, not a signature or proof that a check really ran.
  Trust the record producer and review the referenced artifacts separately.
- Supply a trusted current plan, not one reconstructed from the old record.
- Each entry's inputs include the check implementation, relevant data, configuration, and any other
  material setting such as a runtime version. Use stable relative paths with `/` for portability.
- Capture fingerprints for the inputs the runner actually used. Keep inputs unchanged through the
  run, or compare snapshots before and after and discard the result if they differ.
- A runner's green exit does not count if the required check was skipped or not collected.
- Don't supply secrets in files, values, invocations, notes, or artifact references. A hash is not
  redaction. Keep only non-secret identifiers and references in the record, not raw logs.

## Local changed-test evidence

- Record material inputs for an `offline.changed-tests` run: the resolved base commit, the code and
  test inputs in the checkout (including local edits), selected suites, runner and configuration,
  dependencies, and relevant non-secret environment settings such as platform and versions.
- Neither `--plan` nor `--list` can earn `PASS` for `offline.changed-tests`, even with exit `0`.
  Use `NOT RUN` if you only inspected selection.
- For `PASS`, reference evidence from the actual run showing that the required tests were
  collected, executed, and passed.

## Replay and readiness

[`regression-replay.mjs --record`](../scripts/regression-replay.mjs) writes a record;
[`pr-readiness.mjs check`](../scripts/pr-readiness.mjs) consumes one. Usage is in their headers.

- Review the replay reports for private data before sharing them.
- A standalone replay record is evidence for that assertion, not a replacement for the PR's
  required checks.
