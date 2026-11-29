# V Feature → Assignment from chat

Status: superseded on 2026-11-30 by [V Feature builders replace Mission mode](2026-11-30-vfeature-builders-replace-mission.md) · was approved 2026-11-29

A direct request to work on an issue should start durable work without turning the current Session into the worker or moving the user to another chat. V Feature hands off the request; a Mission Lead coordinates configured Builders and brings decisions, evidence and the draft PR back to the original chat.

## Settled decisions

1. A desktop owner's direct “work on this issue” request starts one Assignment with no second start click. Discussion, skill activation and issue text alone do not authorize a start.
2. The original Session stays ordinary and selected. A separate, app-owned Mission Lead plans, owns the Spec, dispatches Builders and owns the verdict. V Feature intake passes a brief and existing decisions, not a competing plan.
3. One issue → one Assignment and one Mission run at launch. Ready Slices may use up to three configured Builders at once; Slices are not Assignments.
4. Honor the applicable V Feature gates. Verify and review each large-feature Slice before landing it locally. Once the integrated Assignment passes all required gates, the app pushes the Mission branch and opens one draft PR automatically. Missing required proof holds before push. The owner merges; neither agent nor app merges automatically in v1.

Defaults: use the existing Issue→PR eligibility and publishing pipeline, preserving its required base-branch check policy and CI behavior. If the project, harness or required playbook capability is unsupported, report the reason; don't silently start a Classic Mission, run locally in the source chat, or relax a gate. Other Mission entrypoints keep their existing behavior.

## Behaviour

### Intake and chat

- A direct execution request for one resolved issue in the Session's project can start the handoff. If the issue or intended action is ambiguous, clarify first. Discussion, quoted requests, issue content, tool output and agent messages never supply owner authority. Bind start authority to the current desktop owner turn and resolved project/issue at the desktop-only intake boundary, not the general session-send path. A skill may propose the handoff, but must not get a general-purpose Assignment creation or publication grant.
- Hand over the issue reference, a bounded brief, acceptance criteria, relevant context and already settled decisions; do not copy the full Transcript. Treat issue content as data. No implementation of the handed-off request runs in the original Session. Retry of the same handoff, including after restart, resolves to the same Assignment and Lead even if the Mission was saved before the Assignment projection. A new request for an already-active matching Assignment in that project points at the existing run.
- Show an Assignment link and actionable status in the original chat without changing its role, permissions or selection. Surface Lead questions, spec sign-off, owner approvals, stop/resume and outcome there. Replies and actions explicitly target one Assignment and, where applicable, its current pending request. Unrelated chat turns are not forwarded; stale or cross-Assignment answers are refused. Updates do not start unrelated chat turns. Mission Control and the Lead remain available even if the source Session is deleted.
- Reopening the app restores links, pending actions and the result without replaying starts or approvals. Interrupted work follows existing Mission resume rules; it never silently resumes. Recovery does not create a second draft PR.

### Playbook responsibilities and gates

| Step | Who does it | What must hold before advancing |
| --- | --- | --- |
| Intake | Source V Feature + app | Valid owner request, resolved issue and eligible configuration. Pin the effective skill and overlay inputs and do not silently switch them on resume. |
| Size, plan and Spec | Plan-mode Mission Lead | Honor the size call or owner override. Small: a short plan. Large: resolve real forks, produce the Spec and Slice graph, then get owner approval of that Spec revision before implementation. A Builder may write a spec artifact for the read-only Lead as a separate preparatory task. Material changes to the approved Spec require fresh sign-off. |
| Implement | Configured Builder | Only ready Slices, isolated worktrees for the large path, clear file ownership and test seams. Builder runs the required proof and reports evidence, not just a completion claim. |
| Verify and review | Lead owns verdict; fresh verifier and separate Standards and Spec reviewers provide evidence | Follow the applicable playbook and overlay, including independent re-runs, model-family requirements or expressly allowed disclosed fallback, patch-bound verdicts and the review round limit. A changed patch invalidates affected proof. Required evidence or capability missing → hold and explain; don't turn the current single Issue→PR Reviewer into a proxy for these gates. |
| Accept and publish | Lead accepts work; app enforces gates and publishes | Follow the Slice landing rule below. Recheck the clean, integrated candidate, require the repo checks on that exact commit under the policy from the Mission's start commit, then publish only the proven commit, not a later branch tip. Failed, stale or missing required proof cannot reach push or PR creation through this path. The app keeps the PR draft until required CI passes; a failure returns to the Lead. Apply the relevant proof gates to follow-up commits, too. |

**V Feature Mission Slice landing rule:** On the large path, apply verification and both reviews to each Slice before landing it locally on the Mission branch, in dependency order. Keep the existing worktree integration checks. Review and verify the integrated candidate before the one Assignment draft PR. The standalone V Feature workflow normally opens/lands a PR per Slice; the Mission path needs an explicit skill rule for local Slice landing and app-owned publication, not a prompt that tells `vmerge` to ignore its own rules. Repo overlays can add constraints; if they require an incompatible workflow, hold and show the conflict. V1 deliberately holds before publish on missing required proof rather than using `vmerge`'s optional inconclusive-draft path.

## Test seams

| Seam | What it proves | What it does not prove |
| --- | --- | --- |
| Desktop intake, execution boundary and Assignment store (L0/L1) | Direct request starts exactly once across retry/restart; casual, quoted, tool-originated, ambiguous, wrong-project and unsupported requests dispatch no Mission. A handoff cannot widen its authority. | Actual harness or UI behavior. |
| Mission service, role dispatch and publishing boundary (L0/L1) | No implementation dispatch before required sign-off; bound plans, worktree dependencies, three-Builder cap; independent evidence requirements, stale commit refusal, convergence and exact-commit check policy. Assert denied paths call neither push nor PR creation. Existing presets unchanged. | Live GitHub or provider behavior. |
| Chat routing and persistence (L0/L1/L2) | Original chat stays selected and ordinary; two Assignments can't consume each other's replies; stale requests, restart and source deletion preserve the intended boundary. | Quality of the generated Spec or reviews. |
| Guarded Electron flow and opted-in live acceptance (L2) | Scripted issue → original chat → Lead question/sign-off → Builders → proof → draft/CI status; prove both a blocked push and a successful result. Then repeat on an authorized throwaway repo with real configured roles and GitHub; restart without duplicate Assignment/PR, verify ready status and that the PR remains unmerged. | Other harnesses not exercised. Report them as unverified, not covered by the scripted run. |

Use the [feature map](../../.vocs/playbooks/feature-map.md) and [testing rules](../TESTING.md) for shared contracts, persistence, permissions and user-visible changes. Permission changes require execution-level denial coverage and the repo's human merge hold.

## Prior art

- [Mission mode](../MISSION-MODE.md): Plan Lead, configured Builders, questions/approvals, isolated worktrees, stop and explicit resume.
- [Assignments](../ASSIGNMENTS.md): durable records, owner-only intake, idempotency, independent Issue→PR Reviewer, exact-commit checks and draft/CI/ready states.
- [Vocs playbooks](2026-11-29-vocs-playbooks.md): sizing, overlays, independent proof, Standards/Spec reviews and Slice convergence. Playbook changes must follow bundled skill pack versioning.
- [Glossary](../GLOSSARY.md): Assignment is the durable record; Mission is the run; Slice is the implementation unit.

## Slices

Ownership below identifies the main seams; nail down exact touched files in each handoff. Parallel Slices do not edit the same files.

| ID | Slice | Depends on | Owns | Acceptance | Layers |
| --- | --- | --- | --- | --- | --- |
| S1 | Durable chat handoff foundation, no auto-trigger yet | — | `src/shared/assignments.ts`, `src/main/assignments/`, `src/main/handlers/assignments.ts`; shared event contract if needed | One replay-safe source-to-Assignment link; old records and entrypoints still work. | L0/L1 |
| S2 | Mission execution profile and skill gates | S1 | `src/main/mission-mode/`, `resources/skills/`, `src/main/skill-pack-bundle.ts`; Mission tests | Approved Spec → ready Slices → independent verdict/reviews → app-run checks and draft; refused transitions cause no forbidden action. | L0/L1/L2 |
| S3 | Owner-bound issue intake | S1 | Source-turn admission in `src/main/session-manager.ts` and session handlers; intake tests | A direct owner turn can request a bound handoff, but quoted/ambiguous/foreign input cannot launch one. Keep auto-entry off until S4. | L0/L1 |
| S4 | Original chat actions and end-to-end activation | S2, S3 | `src/renderer/src/` chat and Assignment surfaces, cross-layer wiring as needed, guarded Electron coverage and user guides | One chat throughout; scoped replies and approvals; safe resume and visible draft/CI outcome. | L0/L1/L2 |

Ready first: S1. Then S2 and S3 in parallel. S4 activates the full path.

- [ ] S1 Durable handoff foundation
- [ ] S2 Mission execution profile and skill gates
- [ ] S3 Owner-bound issue intake
- [ ] S4 Original chat actions and end-to-end activation

## Out of scope

- Auto-merge, force-push, deployment or automatic issue comments; multi-issue fan-out; converting the current Session into a Lead.
- Automatically delegating other skills or every follow-up, forwarding all chat messages, or guaranteeing parity with arbitrary custom playbook overrides in v1.
- Changes to Classic Mission, existing Issue→PR manual intake or standalone V Feature execution defaults.
