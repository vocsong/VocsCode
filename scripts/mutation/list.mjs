/**
 * Mistakes in the review, verification and merge code that the tests have to notice. `find` is in `file` exactly once and
 * becomes `replace`; `test` in `testFile` then has to fail. `why` says what the mistake would do to the user.
 *
 * `test` is the full name: that of every `describe` around it, then its own, with spaces between. When the code moved on
 * and an entry is invalid, write it anew for what the code does now, or take it out if that decision is gone.
 * Breaks in `bots/jobs.ts` and `bots/job-pr.ts` are still missing: both are being changed (slice S14).
 */
const EVALUATE = 'src/main/verification/evaluate.ts';
const GITHUB = 'src/main/verification/github.ts';
const SERVICE = 'src/main/review/service.ts';
const BASE = 'src/main/review/base.ts';
const REPORT = 'src/main/review/report.ts';
const VERIFICATION_TEST = 'tests/verification.test.ts';
const MERGE_TEST = 'tests/review-merge.test.ts';
const RECOVERY_TEST = 'tests/review-recovery.test.ts';
/** Tests that were added because a break of this list survived. */
const GAPS_TEST = 'tests/review-mutation-gaps.test.ts';

export const BREAKS = [
  // ---- a stale commit ----
  {
    id: 'stale-result-counts',
    why: 'A review of an older commit would count for the one the job is at now.',
    file: SERVICE,
    find: "if (report && await this.lookAtHead(job) !== candidate.head) run.cut ??=",
    replace: "if (report && await this.lookAtHead(job) === undefined) run.cut ??=",
    testFile: 'tests/review-service.test.ts',
    test: 'round one E03: a result for an older commit is history, whatever it says'
  },
  {
    id: 'stale-waiver-counts',
    why: 'An owner’s waiver for one commit would also let every later one through.',
    file: EVALUATE,
    find: "else if (subject.head !== pr.head) reasons.push(why('decision-other-commit'));",
    replace: '',
    testFile: VERIFICATION_TEST,
    test: 'E19: an old or foreign waiver does not count from an older commit'
  },
  {
    id: 'changed-patch-keeps-review',
    why: 'A file that both sides changed would keep its old review after the target moved.',
    file: BASE,
    find: 'if (both.length) return again(',
    replace: 'if (both.length < 0) return again(',
    testFile: 'tests/review-base.test.ts',
    test: 'N07: is done again after a move in the same file, elsewhere in it'
  },
  {
    id: 'ci-of-older-target-counts',
    why: 'Hosted checks that ran against an older develop would count for today’s.',
    file: EVALUATE,
    find: "else if (latest.binding.base !== input.targetTip) item.reasons.push(why('ci-other-base'));",
    replace: '',
    testFile: VERIFICATION_TEST,
    test: 'E20: local list clear, something else open stays held when CI tested an older base'
  },
  {
    id: 'merge-without-testing-together',
    why: 'The app would merge a commit whose required checks never ran together with the target as it is now.',
    file: SERVICE,
    find: 'const old = checks.filter(({ base }) => base !== tip);',
    replace: 'const old = checks.filter(({ base }) => !base);',
    testFile: MERGE_TEST,
    test: 'N06, N08: a review survives an unconnected move, and the merge waits until GitHub has tested the two together'
  },
  // ---- something missing that is taken for a yes ----
  {
    id: 'missing-check-passes',
    why: 'A required hosted check that never started would count as passed.',
    file: EVALUATE,
    find: "if (!latest) item.reasons.push(why('ci-missing'));",
    replace: "if (!latest) item.state = 'met';",
    testFile: VERIFICATION_TEST,
    test: 'E20: local list clear, something else open stays held when CI has not started'
  },
  {
    id: 'skipped-check-passes',
    why: 'GitHub calls a skipped job successful. The app would do the same.',
    file: GITHUB,
    find: "SKIPPED: 'skipped'",
    replace: "SKIPPED: 'passed'",
    testFile: VERIFICATION_TEST,
    test: 'E20: local list clear, something else open stays held when CI was skipped'
  },
  {
    id: 'zero-tests-pass',
    why: 'A test run that ended well without running a test would be proof.',
    file: EVALUATE,
    find: "if (ran === 0) return [why('no-tests-run')];",
    replace: '',
    testFile: VERIFICATION_TEST,
    test: 'E13: exit zero, zero tests does not take an engine pass without a test, although the checklist is clear'
  },
  {
    id: 'pass-with-defect',
    why: 'A reviewer that says “pass” and names a defect would let the change through.',
    file: REPORT,
    find: "if (blocking) return { status: 'inconclusive',",
    replace: "if (blocking && !read) return { status: 'inconclusive',",
    testFile: 'tests/review-report.test.ts',
    test: 'its outcome is only a pass if nothing in it blocks and something was read'
  },
  {
    id: 'lost-report-still-counts',
    why: 'The app would merge on a review whose report is gone or was changed.',
    file: SERVICE,
    find: 'if (passed.some(({ attempt }) => this.lost.has(attempt.id))) return { ask:',
    replace: 'if (!passed.length) return { ask:',
    testFile: GAPS_TEST,
    test: 'asks before a merge that rests on a review whose report is gone'
  },
  {
    id: 'broken-build-confirms-defect',
    why: 'A test that could not even load would confirm the defect it was written for.',
    file: 'src/main/review/repair.ts',
    find: ' && !BROKEN.test(output));',
    replace: ');',
    testFile: GAPS_TEST,
    test: 'a run that could not load the test confirms no defect, though it names the test and says what was described'
  },
  // ---- a stop, a pause or a no that is ignored ----
  {
    id: 'stop-all-ignored',
    why: 'After “Stop all automation” the app would still merge, send and start by itself.',
    file: 'src/main/bots/automation.ts',
    find: 'get stopped(): boolean { return !!this.stop; }',
    replace: 'get stopped(): boolean { return false; }',
    testFile: 'tests/bots-automation.test.ts',
    test: 'Stop all automation merges nothing by itself, but asks'
  },
  {
    id: 'unreadable-stop-goes-on',
    why: 'If the file with the stop switch is damaged, everything would start again although the user had stopped it.',
    file: 'src/main/bots/automation.ts',
    find: 'this.stop = { at: now(), problem:',
    replace: 'void { at: now(), problem:',
    testFile: 'tests/bots-automation.test.ts',
    test: 'Stop all automation counts as stopped if its file is broken, and says why'
  },
  {
    id: 'pause-ignored-before-merge',
    why: 'A job whose review the user paused would be merged once the review had passed.',
    file: SERVICE,
    find: "if (this.isPaused(jobId)) return { ask: 'Its review is paused.' };",
    replace: '',
    testFile: RECOVERY_TEST,
    test: 'Pause review never lets a merge through by itself, also once the review has passed'
  },
  {
    id: 'pause-ignored-before-repair',
    // `goOn` looks for a pause as well, before it prepares them. Breaking only that one changes nothing: this is the last look.
    why: 'Findings would go to the builder although the user paused the review while they were being prepared.',
    file: SERVICE,
    find: 'if (signal.reason instanceof AtWork) throw new AtWork();',
    replace: '',
    testFile: GAPS_TEST,
    test: 'a pause at the last moment keeps the findings from going, until the user goes on'
  },
  {
    id: 'merge-past-new-review',
    why: 'A review that began in the last moment before a merge would not hold it.',
    file: SERVICE,
    find: "return this.isActive(jobId) || this.isPaused(jobId) || !!scope && this.standing(scope).some(({ attempt }) => attempt && attempt.status !== 'passed');",
    replace: 'return false && !!scope;',
    testFile: MERGE_TEST,
    test: 'sends no merge past a review that began while GitHub was asked, and goes on after it'
  },
  // ---- somebody or something that has no right to it ----
  {
    id: 'anyone-can-waive',
    why: 'Any person who can comment could waive a check that only the owner may waive.',
    file: EVALUATE,
    find: "if (decision.who.kind !== 'person' || decision.who.role !== 'owner') reasons.push(why('waiver-not-owner'));",
    replace: '',
    testFile: VERIFICATION_TEST,
    test: 'E19: an old or foreign waiver does not count from somebody else'
  },
  {
    id: 'policy-from-the-change',
    why: 'A change could bring its own, easier rules and be judged by them.',
    file: EVALUATE,
    find: "policySource.mode !== 'base' || ",
    replace: '',
    testFile: VERIFICATION_TEST,
    test: 'E14: the change weakens policy or helper does not take records made with the proposed policy or helper'
  },
  {
    id: 'other-number-merges',
    why: '“Merge 13” would also merge the job with pull request 12.',
    file: 'src/main/bots/merge-words.ts',
    find: 'if (!command || number && Number(number) !== job.pr?.number) return undefined;',
    replace: 'if (!command) return undefined;',
    testFile: 'tests/bots-merge-words.test.ts',
    test: 'a message that is only a merge command “Merge 999” is not one'
  },
  {
    id: 'reviewer-gets-any-tool',
    why: 'A reviewer could run commands and write files instead of only reading its copy.',
    file: 'src/main/review/gate.ts',
    find: "if (!known) return refuse('A reviewer can only read and search. This tool is not available.');",
    replace: 'if (!known) return { allow: true, input };',
    testFile: 'tests/review-gate.test.ts',
    test: 'leaving the copy is refused for the tool Bash'
  }
];
