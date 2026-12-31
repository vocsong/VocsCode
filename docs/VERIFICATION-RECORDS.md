# Portable verification records

Schema, commands and exit codes are owned by `vstack` (`vstack plan`, `vstack verify`, `vstack gate`,
and `vstack replay`) against [`.vstack/policy.json`](../.vstack/policy.json).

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

## What a job's card reads

**What holds this change** on a bot job's card looks in `.vstack-state/evidence/` of the main checkout, where the
playbooks' engine wrapper saves its output. It takes the newest records that name the pull request's head, whatever
the files are called:

- `*.plan.json` and `*.vstack-report.json`: the output of `vstack plan` and `vstack verify`, unchanged.
- `*.develop.json`: a run of the target branch's `develop.mjs`, as `{ schemaVersion: 1, helperBlob, planSha256,
  reportSha256, exitCode, output }`. `helperBlob` is the Git blob of the helper that ran, the digests are of the two
  files it was given, and `output` is what it printed. No tool writes this file yet.

Nothing else is read as evidence, and a result written only in the pull request stays open on the card. The app runs
neither the engine nor the helper for this. The records are not signed.

## Replay and readiness

`vstack replay` writes a pinned fails-before / passes-after record; `vstack gate` verifies
freshness, completeness, and signatures for the observed PR head.

- Review the replay reports for private data before sharing them.
- A standalone replay record is evidence for that assertion, not a replacement for the PR's
  required checks.

## Bootstrap signing trust (owner action, not a gate waiver)

This section describes the proposed **strict signed gate**, not ordinary `develop` integration. For those PRs use the [develop checklist](../.vstack/merge.md#develop-checklist), including its independent review, evidence and advisory live-check rules. The [key-free isolation pilot](../scripts/vstack-isolation/README.md) is advisory only. It neither requests signing keys nor satisfies a signed gate.

An empty `keys` array in the [protected policy](../.vstack/policy.json) cannot authenticate a runner report or a `review.prose` attestation. Passing hosted CI and an owner request to merge are not substitutes. Adding keys on a candidate branch cannot authorize that candidate.

For plans requiring runnable checks and `review.prose` only, the proposed minimum is two **distinct** Ed25519 public keys. This template is deliberately incomplete and inactive. Do not use placeholder strings as keys or overwrite an existing allowlist.

```json
{
  "keys": [
    { "id": "vocscode-runner", "roles": ["runner"], "publicKey": "<controller public PEM>" },
    { "id": "vocscode-reviewer", "roles": ["reviewer"], "publicKey": "<independent reviewer public PEM>" }
  ]
}
```

1. The owner names the controller and independent reviewer, verifies both public PEM fingerprints out of band and records their custody and rotation contacts. Do not send private keys to an agent or place them in a checkout, test process, artifact or PR. The implementer must not sign. Neither role above grants policy-owner or general approval authority.
2. The owner establishes the initial trust root through protected repository administration before relying on it. Keep that change separate from product changes. Preserve the protected base policy byte-for-byte apart from the reviewed `keys` entries. Do not weaken checks, use candidate-supplied pins, or accept a self-signed bootstrap. If the existing controller cannot authorize initial trust, stop for the repository administrator. Replan protected policy work separately; the two roles above do not cover every possible plan.
3. After trusted provisioning, the controller obtains a fresh protected base, exact candidate, owner-approved v2 task and its trusted SHA-256. Rebase where needed: an old merge base with no keys is still untrusted. Recompute `vstack plan` and run `vstack verify` in a disposable isolated checkout. Sign runnable results using the protected vstack `runner` identity, never from a process accessible to candidate code.
4. The independent reviewer reads the exact prose diff, runs `node scripts/check-doc-links.mjs`, and supplies `vstack attest --type evidence` for `review.prose` with the current binding, check definition and input fingerprints. A generic review alone does not satisfy that check. The current policy classifies `review.prose` as `contract`: the pinned CLI also requires `--counts` from a real, complete test run (at least one test, all passing, zero failures, skips, cancellations and todos). A file count from the link checker is not a test count. Until the protected policy defines a reproducible counted contract or separately resolves this mismatch, leave signed prose verification blocked. Never invent counts. Collect any other independent reviews or approvals the plan and repository require.
5. The controller runs `vstack gate` against the same pins with the signed report (`--carry`) and evidence (`--attestations`). On a disposable test candidate, verify that missing evidence, an unlisted key, a changed binding and a modified signature all fail. Require a successful positive control before rollout. Replan on any input change. Keep branch protections, CI, permission holds and manual live gates independent.

For revocation, remove the affected public key through the protected trust process, discard evidence relying on it, and obtain fresh signatures. Do not revert to unsigned acceptance.

### Proposed GitHub Actions workflow (inactive design)

For a rehearsal only, use a manual dispatch on protected `develop` with a PR number as the only request input. This does not qualify `master` or a release: each strict target needs its own approved controller, base policy, environment restrictions and evidence. Keep the existing PR checks. Do not reuse a deployment environment or grant a PR job signing secrets.

| Stage | Trust boundary | Required output |
| --- | --- | --- |
| Resolve | Read-only controller from protected code; require the expected repository, open PR into `develop`, immutable head and trusted base. Pin tool, task and policy independently of the candidate. | Exact binding and required checks for the reviewer. |
| Verify | A dedicated branch-restricted `vstack-runner` environment, not a repository-wide secret. Require owner approval before releasing the runner key. Only the trusted controller can sign. Run candidate code in an isolated execution boundary with no access to the signing process, workspace, tokens or report channel. | Signed verification report for that binding. Stop here until the isolation boundary is proven. |
| Review | The independent human reviewer reviews the exact diff and test results. Run candidate checks without signing material. Sign `review.prose` separately on a trusted device using the reviewer identity; submit the signed envelope, never the key. | Independently signed evidence. Neither a PR comment nor a GitHub environment approval is this signature. |
| Gate | Protected controller, no execution of PR code. Validate the signed inputs, re-fetch the PR head and base, reject drift, and report the result for the exact head. | A recorded decision, not an automatic merge or deployment. |

A GitHub-hosted PR job plus a second job that signs whatever the first uploads is insufficient. The pinned CLI cannot turn an unsigned report into trusted carry by signing a later gate result. Before enabling this workflow, demonstrate isolation and tamper rejection on disposable inputs. If an isolated verification environment is unavailable, leave signing disabled.

When the owner also opened the PR, do not rely on a GitHub self-approval. The controller must distinguish the actual implementer from the independent human signer. If the owner implemented the change or the task does not establish independence, use another reviewer.
