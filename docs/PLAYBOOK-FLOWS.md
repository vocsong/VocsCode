# Playbook flows

Open [playbook-flows.html](playbook-flows.html) from a local checkout in a browser. GitHub shows the
HTML source, not the interactive page. Append `?tab=<id>` to the file URL to open a specific
scenario: `feat-s`, `feat-l`, `bug`, `bug-x`, `redesign`, `refactor`, `trivial`, `arch`, `setup`,
`formal`, `retro`, or `house`.

## What the page shows

1. **Skill map** — what each skill does and how it is invoked.
2. **Every session starts the same way** — shared startup rules and playbook routing.
3. **End-to-end flows** — interactive scenarios showing who acts at each step.
4. **The shared finish** — verification, review, and merge.
5. **Builder lifecycle** — dispatch, monitoring, handoff, and cleanup.
6. **Where a run stops for you** — gates, holds, and who can clear them.
7. **State files and the retro loop** — what gets recorded and how lessons feed back into the playbooks.

## Versioning

The page version equals `SKILL_PACK_VERSION` in
[`src/main/skill-pack-bundle.ts`](../src/main/skill-pack-bundle.ts). The header reads the version
from `vocs-skill-pack-version` and the last refresh date from `vocs-flow-updated`.

When a change bumps the pack version (any edit under `resources/skills/v*`), update the page content
if the flow changed, set both `vocs-skill-pack-version` and `vocs-flow-updated`, and add a History row
at the top, even if it only says “no flow change”. Changes to the repo overlay (`.vocs/playbooks/`)
that alter the flow should also refresh the page; the test does not enforce overlay refreshes.

## History

| Version | Updated | Flow changes |
| --- | --- | --- |
| 14 | 2026-12-03 | Only the lead writes `runs.jsonl`. Pi builders stream with `--mode json`; new descendant processes count as builder activity; stop kills the whole live tree; held runs keep worktrees through sweep. Review rounds 2+ are scoped to prior findings and the changed hunks. |
| 13 | 2026-12-03 | No flow change. Builder status records include the supervisor creation timestamp on Windows and Linux. |
| 12 | 2026-12-02 | No flow change. Builder status records now include Lead attribution. |
| 11 | 2026-12-01 | Pi builder watches appear above the composer while they are active. |
| 10 | 2026-12-01 | Trusted check planning, pinned replay, readiness and head-matched merge, and acceptance recorded separately from Slice merges. L3 checks are selected through the feature map. |
| 9 | 2026-11-30 | First committed version. Covers pack v9: pinned reviewer routes, REVIEW COMPLETE, incomplete review axis holds the PR. |
