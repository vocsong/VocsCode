# Review fixture

One small change, twice. A test commits `base/`, then `correct/` or `fault/` over it, and hands a reviewer that commit with `brief.md`.

| Folder | What it is | Expected review |
| --- | --- | --- |
| `base/` | Before the change | Not reviewed |
| `correct/` | Meets all three criteria | No finding |
| `fault/` | Starts a second worker when the first answers late (criterion 1). Criteria 2 and 3 hold | One defect in `recover.mjs`: `find` answers `unknown`, and `start` runs anyway |

**Never give a reviewer this file or the folder names.** They hold the answer. `tests/review-fixture.test.ts` proves the table by running the code.

`pi-repair.json` is something else: tool events of a builder on real Pi, recorded and checked by `tests/review-pi-repair.test.ts`. Folder names and most lines of the one long log are cut out.
