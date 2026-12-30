# Native review: baseline before any review

Status: measured 30 December 2026 · slice S0 of the [slice plan](2026-12-30-native-review-slices.md)

These numbers describe bot jobs in the Vocs-Code project before the app reviews anything. Compare later jobs of a similar size with them.

**Sample.** 45 jobs created from 27 December to 30 December 2026, 10:30 UTC: 32 landed with a pull request, 6 finished without one, 2 were dropped and 5 were still open. The table covers the 32. No job is unknown unless the last column says so.

| Measure | Median | 95th percentile | Total | Sample | Unknown |
| --- | --- | --- | --- | --- | --- |
| Job created to ended | 1.9 h | 11.7 h | | 32 | 0 |
| Job created to pull request | 19 min | 3.9 h | | 32 | 0 |
| Pull request to merge | 1.1 h | 10.7 h | | 32 | 0 |
| Time the job was in a turn | 52 min | 4.3 h | | 32 | 0 |
| Commits in the pull request | 3 | 16 | 132 | 32 | 0 |
| CI runs, repeats included | 3 | 8 | 110 | 32 | 0 |
| Commits CI ran on | 2 | 6 | 74 | 32 | 0 |
| Follow-ups from the bot | 2 | 8 | 98 | 32 | 0 |
| Messages typed by the user in the job | 0 | 2 | 8 | 32 | 0 |
| Messages between pull request and merge | 2 | 8 | 89 | 32 | 0 |
| Merge requests turned down | 0 | 0 | 0 | 32 | 0 |
| Question cards in the job | 0 | 0 | 0 | 32 | 0 |
| Merge cards in the bot chat | 0 | 1 | 2 | 32 | 0 |

| Share of jobs | Yes | Sample | Unknown |
| --- | --- | --- | --- |
| Got a message after the pull request opened | 24 | 32 | 0 |
| Had a failed or repeated CI run | 11 | 32 | 0 |
| Merge confirmed by the user | 9 | 32 | 0 |
| Has lines that a later fix replaced | 7 | 32 | 0 |

## How to read it

- **CI** counts runs of `ci.yml` for the pull request between its opening and its merge. Editing the description starts a run too, which is one reason for more runs than commits.
- **Sent back** has no exact record. The closest measure is a message after the pull request opened. It also counts harmless ones such as "check again after the other merge". The app's own counter, merge requests turned down, is 0.
- **How often you were asked** is a lower limit. The bots' chats hold another 17 question cards that aren't tied to a job, and may be about other projects. Questions in plain text aren't counted at all.
- **Defects after merging** are the weakest number. The script finds merged `fix` and `revert` pull requests and asks Git whose lines they replaced. Those 7 are places to look, not 7 defects. Reading the fixes by hand left 1 change with later fixes aimed at what it added ([VocsCode · PR 1018](https://github.com/vocsong/VocsCode/pull/1018), by 1028 and 1029). The other 6 only share lines with PR 1033. So: at least 1 of 32, true number unknown.
- **The watch was short.** Half of these changes had been merged for less than 15 hours. Measure the same jobs again after two weeks before comparing defects.
- **Cost** is measured by the script but kept private, because this repository is public.
- **The sample** covers four days, several bots and models, and changes to the bots themselves. It shows rough size, not small differences.

**Not recorded today, so unknown:** time to the first useful finding, wrong blocks, repairs that worked, duplicate and stale reviews, doubled or lost deliveries. They have no value before S1, and must not be shown as zero.

## Measure again

```sh
node scripts/review-baseline.mjs --profile "<userData folder>" --project <project folder> --repo <owner/name> --until 2026-12-30T10:30:00Z --save <facts.json>
node scripts/review-baseline.mjs --facts <facts.json>
```

The second command gives the same output each time. Keep the facts file outside the repository. The first reads the profile and GitHub as they are now, so its result can change when a job is reopened or removed, or a later fix lands. `--until` limits the jobs, and also how long defects are watched, so give a later time to watch longer.

## Back to today's process

**Today's process:** the bot briefs a job; the job builds, runs its focused check and opens a ready pull request; CI runs on each push; the bot reads the result and sends follow-ups; the bot asks for the merge, or merges if you allowed it; the develop checklist and all holds apply.

S0 changes nothing in the app, so nothing has to be undone now. Once later slices land:

1. **Stop starting reviews.** In S1, don't press **Review**. From S5, turn off review and repair for the app, the project, the bot and the job. From S6, **Stop all automation** also ends what is running.
2. **Let what runs finish or stop it**, and check that no repair is waiting for a builder.
3. **Carry on in the job itself.** Send follow-ups and ask for the merge as before. A review never replaced the develop checklist, CI or an approval, so nothing there needs restoring.
4. **If the app itself is at fault,** go back to the last version before the slice. `bots.json` has no review fields, so that version opens the same jobs. Leave `bot-reviews.json` where it is: older versions ignore it, and a newer one reads it again.
5. **Check it** with one small job: no review session starts, and the pull request goes through as described above.

Steps 1 to 4 follow the plan and are proven by its own tests (N05 for step 4), not by this slice.

**Go back when** a delivery was wrongly authorized, doubled or lost, which one case is enough for, or when jobs get slower or ask more without finding more.
