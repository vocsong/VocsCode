# Feature map — Vocs Code

Required checks come from [scripts/check-policy.json](../../scripts/check-policy.json), not from this file. Plan a diff with `node scripts/check-plan.mjs --base <sha> --candidate <sha>`; for a trusted plan, run the base copy from the repo root:

```bash
git show <base>:scripts/check-plan.mjs > <tmp>/check-plan.mjs &&
  node <tmp>/check-plan.mjs --repo . --base <sha> --candidate <sha>
```

Run every `required` check in the plan. The id prefix gives the layer: `static.` is L0, `offline.` is L1, `e2e.`, `live.` and `review.e2e-coverage` are L2, `formal.` is L3, `measurement.` is Measurement. A check you can't run (`blocked`) leaves its layer INCONCLUSIVE. For fails-before proof use [regression-replay](../../scripts/regression-replay.mjs); record results in the format [verify-evidence](../../scripts/verify-evidence.mjs) validates.

Not in the policy:

- **Uncertain scope or a shared contract:** run `npm run test:changed` ([develop verification](../../docs/TESTING.md#before-marking-a-develop-pr-ready-for-review)).
- **Performance claims:** need a measurement that passes the [benchmark checklist](../../resources/skills/vverify/benchmark.md).
- **High-risk areas** (blast-radius pass in review): session lifecycle, permission gating, IPC handlers, persistence, harness adapters. Their required test shapes are in [TESTING.md](../../docs/TESTING.md#coverage-rules-for-high-risk-paths).
- **L3 checks** are the `formal.*` suite rules in the policy; each test's header says what it leaves out. Add one as `tests/formal-<area>.test.ts` plus a policy rule, never as a `formal/*.md` file. Candidates, in priority order: wider session lifecycle coverage (startup failures, disposal races, app restart), then permission gating (a denied operation never executes).
