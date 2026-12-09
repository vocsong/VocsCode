# Context benchmark: Vocs Code

Reference results from the opt-in offline context benchmark (Context Engineering Engine, milestone CTX-M2). It runs fixed tasks through the real Pi SDK worker with the read-only context observer on and a scripted model on a loopback provider, then records what each model call was given, by category. Nothing leaves the machine and nothing is spent: the outcome tests the harness path and the context it assembles, not model quality. The design is in the [Context Engineering Engine specification](specs/2026-12-08-context-engineering-engine.md) (H10, H19 slice CE3).

## Running it

```sh
VOCS_CODE_PI_SDK_PACKAGE_DIR=/absolute/path/to/@earendil-works/pi-coding-agent node scripts/benchmark-context.mjs
```

| Option | Effect |
| --- | --- |
| `--out <dir>` | Write results there instead of a new temp directory. |
| `--task <id>` | Run only that task; repeatable. Task IDs are in [`tests/fixtures/context-benchmarks/tasks.mjs`](../tests/fixtures/context-benchmarks/tasks.mjs). |
| `--repeat <n>` | Run each task 1 to 20 times. |
| `--resume` | Keep the runs already in `--out` and run only the missing ones. A folder continues the plan it was started with (`plan.json`): the same tasks, repeat count and task module. More repeats or other tasks are another experiment and need a new folder. Refused when a kept run came from other code (the commit plus any uncommitted changes), another environment or another tool set, or when a kept run's trace no longer checks out (missing, unparseable, out of sequence, or no longer giving the metrics in its row). An unreadable `runs.jsonl` stops the command before anything is touched. A trace left by a run interrupted before its row was written is removed and the run redone. |
| `--dry-run` | Print the planned runs and write nothing. |
| `--tasks-module <file>` | Use another task module instead of the fixed tasks. For tests that need a run the shipped tasks never make, such as a write the approvals must deny. |

There is deliberately no live mode. Paid model runs wait for a budget the owner sets once this offline runner works (spec amendment CA07).

The SDK must be Pi 1.8.0, the same pin as `resources/pi/sdk-version.mjs`; with any other version every run is recorded as `unsupported`. The command exits 0 only when every run passed, 1 when any run did not, and 2 when it could not start. Ctrl+C or SIGTERM stops the worker, removes the run's temp folder, and records the interrupted run as `aborted` before exiting.

Each run gets its own temp folder holding the project, a Pi profile and a home, and the worker gets nothing from your shell's environment beyond `PATH` and `SystemRoot`. The fixture's approvals allow only a write or edit whose path stays inside the project, both as written and as Pi itself resolves it, following links and junctions; a path in a spelling Pi rewrites (`@`, `~`, `file:`, Unicode spaces) is denied outright. Any denial makes the run `invalid`. A run is refused before it starts if Pi would load an `AGENTS.md` or `CLAUDE.md` from a folder above the temp folder.

## Output

| File | Contents |
| --- | --- |
| `runs.jsonl` | One record per run: task and version, the variable under test (`context-profile`), variant `A-native`, base commit, harness, tool-set and environment digests, outcome, grade and metrics (numbers or `null` only, with per-category context bytes as `bytes.<category>`). This is the detail behind each trial in `eval-run.json`. |
| `plan.json` | The plan, fixed before the first run: the tasks and their versions, the repeat count, and digests of the task module, the graders and the fixture files. The digests cover the task module file itself, not files it imports; the shipped module imports only Node built-ins. |
| `eval-run.json` | The shared evaluation record that vstack owns (spec amendment CA06; vstack `schemas/eval-run.schema.json`, version 1). One record for the whole folder: the plan, the pinned baseline profile, and one trial per run, each tied to its trace file by digest. `vstack eval --run <out>/eval-run.json` ingests it. See [The shared evaluation record](#the-shared-evaluation-record) for when it is written. |
| `traces/<run>.jsonl` | The observer's metadata records for that run, one per model call. Sizes and token numbers only, never content. A run whose records are not one per provider request, in the observer's unbroken sequence, is marked `invalid`. |
| `manifest.json` | Tasks, environment (including the SDK's version and install path length), the hashed Pi resource tree and SDK build, and a behaviour digest per run. The digest ignores timing, run identity and provenance (commit, tool-set and environment references, which the manifest records beside it), so two runs that behaved the same share it, even on another commit. Pi puts the workspace's absolute path and its own documentation paths in its system prompt, so the measured bytes, and with them the digest, depend on the lengths of the temp folder path and the SDK install path. The environment records both (`tempRootBytes`, `sdkPathBytes`), and digests compare only between runs where they match. |
| `summary.md` | A table per task. |

Outcomes follow the spec's H10.5 list. A run that ended on an error is `fail` and one that was aborted `aborted`; one that ran out of time is `timeout`.

A run that could not start, was denied a tool, hit an extension error, left records that do not match its requests, had a model call with no usage (missing data), or whose worker did not exit with code 0 is `invalid`. None is dropped, and the reason is in the record's `limitations`, in fixed words that never carry fixture content. Unknown token numbers stay `null`, never zero.

## The shared evaluation record

`eval-run.json` is what leaves this repository: vstack ingests it, and `runs.jsonl` stays behind as the detail. So the runner writes it only when every statement in it holds:

- **Every planned trial has a run.** The plan is fixed before the first run, and a missing, extra or repeated run means no record.
- **The working tree is clean, and stays as it was.** The record names the one commit the code ran from, so uncommitted changes mean no record. The commit and tool set are taken before the first run and again after the last; if they differ, the checkout changed during the run and there is no record. An `--out` folder inside the checkout is left out of this check only when it holds no file tracked in the index or in `HEAD`.
- **The tasks are the shipped ones.** A `--tasks-module` file is outside the commit, so the runner can't vouch for its graders or fixtures.
- **The runs agree on what ran.** The record names one profile, harness, tool set and commit for all its trials, so every run must share them, and each run's task version must be the plan's.
- **Every value fits vstack's schema.** Names, labels, digests and counts are checked against its rules.

Otherwise the runner prints why the record was not written, and removes any earlier one. Three more rules keep an earlier record from outliving the truth:

- **Removed before a run is added.** A run that is interrupted or fails never leaves a record that misses its newest runs. After an interruption the folder has no record until the same command runs again with `--resume`.
- **Removed when a kept trace no longer checks out.** A resume that finds such a trace (missing, unreadable, or not matching its row) stops, and takes the record with it.
- **One run per folder at a time.** The runner holds `benchmark.lock` in the folder while it works, and a second run on the same folder is refused. A lock is never taken over: if a run was killed and left its lock, the runner says so, and you delete `benchmark.lock` before running again.

The record is written in one rename.

What a trial carries:

- **Status.** `pass` and `fail` become `passed` and `failed`, `unsupported` stays, and every other outcome is `blocked`. A run whose trace no longer checks out is `blocked` too, as it is `invalid` in the manifest, and so is a row whose outcome is not one the runner writes.
- **Category**, for anything but a pass: the outcome (`fail`, `timeout`, `aborted`, `invalid`, `unsupported`), or `missing-data` when a model call reported no usage.
- **Usage.** Only what the runner counted itself: the provider's request count and the elapsed time. The scripted provider's token numbers are synthetic, so they stay in `runs.jsonl` and never enter the shared record.
- **A measurement reference**: the SHA-256 of the run's trace file.

The record's ID ends with the plan's ID, so a resumed folder keeps it and another run of the same code gets a new one.

**What these checks are for.** They catch accidents: mixed folders, interrupted runs and damaged files. The output folder itself is trusted and nothing in it is signed, so a deliberately edited `runs.jsonl` can still produce a wrong record. vstack treats the record the same way: its grader and suite are declarations until a caller pins their digests.

## Adding a task

Add an entry to `tests/fixtures/context-benchmarks/tasks.mjs` with a project, a prompt, the scripted model's steps, a `criterion` and a grade. The grade returns only whether the run passed; the record names the criterion, which must be plain words (no paths, values or quotes), or it is recorded as `custom criterion`. Request N to the provider gets step N: a tool call, a fixed reply, or a reply that echoes the last tool result so the grade can prove the tool output reached the model. The grade reads the project afterwards; the agent never sees it. Bump `version` whenever a task changes, because records carry it.

`tests/context-benchmark.integration.test.ts` runs every task twice and requires identical behaviour digests, so a task that is not deterministic fails the suite.

## Reference results

Measured on Windows x64 (build 26300), Core i7-14700K, 63.8 GiB RAM, Node 22.23.5 and Pi SDK 1.8.0, on the CE3 branch before merge (runner at `6893bdba`, with the CE1 observer as merged to `develop` in `c383b42a`), on 9 December 2026. Two runs into separate folders gave identical behaviour digests for every task, and no record carried a warning. Token numbers come from the scripted provider, which reports a quarter of each request body's bytes, so they are stable rather than realistic.

Byte sizes are the observer's, not the provider's: its estimate of the logical request Pi hands it (`context_with_system`), attributed by category. It counts text as UTF-8 bytes and approximates the JSON structure around it without serializing anything. Pi still turns that into the provider payload afterwards, so the two differ, and the categories show shares, not exact wire bytes.

| Task | Model calls | Prompt tokens (all calls) | Context bytes (all calls) | Harness system | Tool schemas | Conversation and tool results |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `read-and-report` | 2 | 7,809 | 30,228 | 10,966 | 18,988 | 274 |
| `write-new-file` | 2 | 7,804 | 30,198 | 10,966 | 18,988 | 244 |
| `read-then-edit` (version 2) | 3 | 11,833 | 45,597 | 16,449 | 28,482 | 666 |

In this baseline the active tool schemas are about 63% of the observed context and the harness system prompt about 36%, in every task. The tasks' own conversation and tool output are under 2%. The fixture projects have no `AGENTS.md`, so project instructions do not appear; real repositories add them.
