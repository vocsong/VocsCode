# Playbook flows

Open [playbook-flows.html](playbook-flows.html) from a local checkout in a browser. GitHub shows the
HTML source, not the interactive page.

## Versioning

The page's version metas and the first History row are enforced by `tests/v-playbooks.test.ts`.

When a change bumps the pack version, update the page content if the flow changed. Changes to the
repo overlay (`.vstack/`) that alter the flow should also refresh the page; the test does
not enforce overlay refreshes.

## History

| Version | Updated | Flow changes |
| --- | --- | --- |
| 17 | 2026-12-06 | Bundled v* playbook skills now come from pinned `vstack` (`0.3.0`), the repo overlay and verification policy moved to `.vstack/` (`.vstack/policy.json`), and `vfeature` defaults to lead-built single slices with parallel builders for two or more ready slices. |
| 16 | 2026-12-06 | Re-dispatch resumes the previous attempt's conversation, mid-turn included (`builders.mjs resume-id` prints its provider resume ID from the JSON log once it shows the harness recorded part of the conversation; Pi `--session`, Claude `--resume`, Codex `exec resume`). It starts cold when there is no id or when the resumed launch fails before it starts working. |
| 15 | 2026-12-06 | A builder that exits without writing its status settles from its recorded exit: new status `unreported` for exit 0 whose last JSON message closed the latest finished turn (read it, then verify or re-dispatch), otherwise `failed`, with the exit and last message in the summary. Claude and Codex builder recipes stream JSON. |
| 14 | 2026-12-03 | Only the lead writes `runs.jsonl`. Pi builders stream with `--mode json`; new descendant processes count as builder activity; stop kills the whole live tree; held runs keep worktrees through sweep. Review rounds 2+ are scoped to prior findings and the changed hunks. |
| 13 | 2026-12-03 | No flow change. Builder status records include the supervisor creation timestamp on Windows and Linux. |
| 12 | 2026-12-02 | No flow change. Builder status records now include Lead attribution. |
| 11 | 2026-12-01 | Pi builder watches appear above the composer while they are active. |
| 10 | 2026-12-01 | Trusted check planning, pinned replay, readiness and head-matched merge, and acceptance recorded separately from Slice merges. L3 checks are selected through the feature map. |
| 9 | 2026-11-30 | First committed version. Covers pack v9: pinned reviewer routes, REVIEW COMPLETE, incomplete review axis holds the PR. |
