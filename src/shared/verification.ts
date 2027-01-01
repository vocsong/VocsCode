/**
 * What exactly holds a change: the engine's raw outcome, the target's checklist, hosted CI and
 * people's decisions, side by side. Built by `src/main/verification/`; nothing here runs a check.
 */

/** `unknown`: it ran, or should have, but nothing proves how it went. Never as good as passed. */
export type CheckResult = 'passed' | 'failed' | 'error' | 'blocked' | 'stale' | 'waived' | 'pending' | 'skipped' | 'not-run' | 'unknown';

/** Everything a result is only true for. A field the producer cannot know is null, never guessed. */
export interface VerificationBinding {
  /** `owner/name` on GitHub. */
  repository: string;
  pullRequest: number;
  /** Full commit ids. */
  base: string | null;
  head: string;
  /** The plan's own identity: patch, policy and task. */
  patchId: string | null;
  policySha256: string | null;
  taskSha256: string | null;
}

export type CheckRunnerRole = 'engine' | 'ci' | 'runner' | 'reviewer' | 'approver' | 'verifier';

/** One execution of one check. */
export interface CheckRun {
  schemaVersion: 1;
  id: string;
  check: string;
  binding: VerificationBinding;
  runner: { role: CheckRunnerRole; name: string };
  environment: { platform: string | null; arch: string | null; node: string | null };
  /** null means the producer did not say. It is never shown as zero. */
  tests: { expected: number | null; run: number | null; skipped: number | null; failed: number | null };
  result: CheckResult;
  startedAt: string | null;
  finishedAt: string | null;
  artifacts: Array<{ name: string; sha256?: string; url?: string }>;
  cost: { durationMs: number | null; usd: number | null };
}

export type DecisionKind = 'review' | 'waiver' | 'approval' | 'merge';

/** What a person, or an agent where the policy allows one, decided about one exact commit. */
export interface Decision {
  schemaVersion: 1;
  id: string;
  kind: DecisionKind;
  /** A waiver names a check, an approval a hold; a review names a check only when it is that check's evidence. */
  subject: { repository: string; pullRequest: number; head: string; check?: string; hold?: string };
  /** Digest of the policy it was made under, when known. */
  policySha256: string | null;
  who: { name: string; kind: 'person' | 'agent'; role: 'owner' | 'approver' | 'reviewer' | 'other' };
  source: { kind: 'app' | 'github-comment' | 'github-review'; url?: string };
  outcome: 'given' | 'refused' | 'inconclusive';
  /** Separate facts about a reviewer. Unknown stays unknown. */
  independence?: { fresh: boolean | null; readOnly: boolean | null; family: 'same' | 'different' | 'unknown' };
  reason: string | null;
  risk: string | null;
  limits: string[];
  at: string;
  ended?: { at: string; why: string };
}

/** Reasons in plain words. `{}` is replaced by the reason's detail. */
export const VERIFICATION_REASONS = {
  'record-missing': 'There is no {} for this change yet.',
  'record-unreadable': 'The {} could not be read.',
  'record-malformed': 'The {} is not in the expected format, so it counts for nothing.',
  'record-stale': 'The {} is for another commit or another base.',
  'record-foreign': 'The {} belongs to another repository or pull request.',
  'record-mismatch': 'The {} does not belong to this plan.',
  'record-incomplete': 'The {} is incomplete.',
  'environment-unknown': 'It is not recorded on which system this ran.',
  'pull-request-closed': 'The pull request is not open.',
  'strict-target': 'Only an ordinary pull request into develop is judged here. {} keeps its own strict process.',
  'target-moved': 'The target branch has moved to {}. Proof has to be refreshed.',
  'target-unknown': 'The current tip of the target branch could not be read.',
  'policy-unreadable': 'The policy on the target branch could not be read. No easier one is used instead.',
  'policy-not-from-base': 'The {} was made with a policy that is not the one on the target branch.',
  'helper-not-from-base': 'The checklist was made with a helper that is not the one on the target branch.',
  'plan-problem': 'The plan reports a problem: {}',
  'plan-incomplete': 'The plan leaves out a check its own rules require: {}.',
  'check-not-run': 'No run of this check is recorded.',
  'check-failed': 'This check failed.',
  'check-error': 'This check could not finish.',
  'check-unknown': 'What this check gave can’t be read, or it checked nothing. That is not a pass.',
  'check-blocked': 'This check was blocked.',
  'check-stale': 'The result of this check is out of date.',
  'check-reused': 'The engine reused an earlier result, from commit {}. The app can’t confirm that it still counts, so this commit needs a run of its own.',
  'check-waived-in-engine': 'The engine lists this check as waived. That is not a pass.',
  'no-tests-run': 'It ended without an error, but no test ran. That is not a pass.',
  'tests-unknown': 'It is not recorded how many tests ran.',
  'tests-skipped': '{} tests were skipped.',
  'checklist-blocks': 'The develop checklist is blocked: {}',
  'checklist-needs-evidence': 'The develop checklist still needs evidence: {}',
  'checklist-contradiction': 'The develop checklist does not mention a problem the engine reports: {}',
  'skips-unreviewed': 'The skipped tests have not been compared with the target branch.',
  'skip-list-incomplete': 'The list of skipped tests does not match the number the engine counted.',
  'skip-other-platform': 'The skipped tests were compared on another system.',
  'skip-new': 'A skipped test is not skipped the same way on the target branch: {}',
  'skip-affected': 'A test this change edits is skipped: {}',
  'skip-unexplained': 'A skipped test is not explained in the pull request: {}',
  'advisory-not-run': 'Not run. The develop rules do not require it.',
  'wrong-producer': 'This result does not come from someone who may supply it: {}',
  'ci-missing': 'This hosted check has not started on this commit.',
  'ci-pending': 'This hosted check is still running.',
  'ci-not-successful': 'This hosted check ended as {}.',
  'ci-base-unknown': 'It is not confirmed that this hosted check tested the current target branch.',
  'ci-other-base': 'This hosted check tested an older target branch.',
  'ci-retried': 'It passed after an earlier attempt did not.',
  'review-missing': 'Nobody has reviewed this commit yet.',
  'review-refused': '{} asked for changes.',
  'review-inconclusive': 'A review has not given a clear result.',
  'review-unanswered': '{} has not given a clear answer for this commit.',
  'review-left-out': 'It was left out. {}',
  'review-stands': '{} The project asks for a review of this commit.',
  'person-required': 'A person has to do this. An agent is not enough here.',
  'not-fresh': 'The reviewer was not a fresh, separate session.',
  'same-family': 'The reviewer uses the same model family as the builder.',
  'family-required': 'A different model family is required here.',
  'family-unknown': 'The model family of the reviewer is unknown.',
  'read-only-review': 'A read-only review does not repeat the proof.',
  'verification-missing': 'Nobody independent has repeated the proof on this commit yet.',
  'same-person': 'The approver has to be someone other than the reviewer.',
  'approval-missing': 'The owner has not approved this for this commit.',
  'approval-refused': '{} refused this.',
  'changes-unknown': 'It could not be worked out which files this change touches.',
  'decision-other-pull-request': 'It was made for another pull request.',
  'decision-other-commit': 'It was made for another commit. A new commit needs a new one.',
  'decision-ended': 'It no longer applies: {}',
  'decision-unused': 'No item here rests on it. This person may not be able to give it, or something else is needed too.',
  'decision-other-policy': 'It was made under another policy.',
  'waiver-not-owner': 'Only the repository owner can waive a check.',
  'waiver-no-check': 'It names no check of this plan.',
  'waiver-not-allowed': 'This check cannot be waived.',
  'waiver-after-run': 'Only a check that has not run can be waived. This one has a result.',
  'waiver-incomplete': 'It does not give both a reason and the accepted risk.',
  'waiver-refused': '{} decided not to waive this check.',
  waived: 'Waived by {}. The check has still not run.'
} as const;

export type VerificationReasonCode = keyof typeof VERIFICATION_REASONS;

export interface VerificationReason {
  code: VerificationReasonCode;
  /** Short data for the text: a name, a number, a commit. */
  detail?: string;
}

export function verificationReasonText({ code, detail }: VerificationReason): string {
  return VERIFICATION_REASONS[code].replace('{}', () => detail ?? 'unknown');
}

export type RequirementSource = 'records' | 'policy' | 'engine' | 'checklist' | 'ci' | 'people';

/** `waived` and `advisory` stay visible as such; neither is a pass. */
export type RequirementState = 'met' | 'waived' | 'advisory' | 'open';

export interface VerificationRequirement {
  id: string;
  title: string;
  source: RequirementSource;
  state: RequirementState;
  /** Set for checks of the plan: whether tests run in it, and who may supply its result where the engine can't. */
  hasTests?: boolean;
  suppliedBy?: string[];
  /** What the engine itself reported for this check, unchanged. */
  engineStatus?: string;
  /** The engine says FAIL although no test failed, because some were skipped. It stays a FAIL. */
  onlySkips?: true;
  /** What ran, with tests run and skipped. */
  runs: CheckRun[];
  /** Ids of the decisions that count here. */
  decisions: string[];
  /** Why it is open, or what to know although it is not. */
  reasons: VerificationReason[];
}

export interface VerificationView {
  subject: {
    repository: string;
    pullRequest: number;
    baseBranch: string | null;
    headBranch: string | null;
    base: string | null;
    head: string | null;
    draft: boolean | null;
  };
  /** Policy and helper as they are on the target branch. */
  trusted: { policySha256: string | null; helperBlob: string | null };
  /** The engine's own words. `current` is false when they are about something else. */
  engine: {
    outcome: string | null;
    current: boolean;
    level: string | null;
    version: string | null;
    environment: CheckRun['environment'];
    reasons: Array<{ code: string; check?: string; detail?: string }>;
  };
  /** The base's `develop.mjs`. `clear` is a clear local list, not permission to merge. */
  checklist: {
    result: 'blocked' | 'evidence-needed' | 'clear' | null;
    current: boolean;
    blocked: string[];
    evidence: string[];
    advisory: string[];
  };
  /** The develop decision over all requirements. It never changes `engine.outcome` and never authorizes a merge. */
  develop: 'ready' | 'held' | 'not-applicable';
  requirements: VerificationRequirement[];
  decisions: Array<{ decision: Decision; counts: boolean; reasons: VerificationReason[] }>;
}

export const openRequirements = (view: VerificationView): VerificationRequirement[] =>
  view.requirements.filter((requirement) => requirement.state === 'open');

/** Who can do something about an open requirement. `outside`: nothing in the app can settle it yet. */
export type VerificationActor = 'job' | 'owner' | 'approver' | 'person' | 'reviewer' | 'verifier' | 'github' | 'outside';

/** What each of them can do, in the order it is shown. */
export const VERIFICATION_ACTORS: Record<VerificationActor, { name: string; can: string }> = {
  job: { name: 'the job', can: 'It can fix this or supply what is missing.' },
  reviewer: { name: 'a separate reviewer', can: 'It has to be a fresh one that did not build this.' },
  person: { name: 'a person', can: 'A person’s review of this commit settles it, or the owner’s.' },
  verifier: { name: 'an independent verifier', can: 'Someone other than the builder has to repeat the proof.' },
  owner: { name: 'the repository’s owner', can: 'Only they can approve, allow or waive it.' },
  approver: { name: 'a second person', can: 'It can’t be the reviewer, and an agent is not enough.' },
  github: { name: 'GitHub', can: 'It is still at work. Wait for it.' },
  outside: { name: 'nobody in the app yet', can: 'The app can’t record or confirm this yet. Check it on the pull request.' }
};

/** null: a remark, which never keeps anything open by itself. */
const REASON_ACTORS: Record<VerificationReasonCode, VerificationActor | null> = {
  'record-missing': 'job', 'record-unreadable': 'job', 'record-malformed': 'job', 'record-stale': 'job', 'record-foreign': 'job', 'record-mismatch': 'job',
  'record-incomplete': 'job', 'environment-unknown': 'job', 'pull-request-closed': 'owner', 'strict-target': 'owner', 'target-moved': 'job', 'target-unknown': 'outside',
  'policy-unreadable': 'outside', 'policy-not-from-base': 'job', 'helper-not-from-base': 'job', 'plan-problem': 'job', 'plan-incomplete': 'job',
  'check-not-run': 'job', 'check-failed': 'job', 'check-error': 'job', 'check-unknown': 'job', 'check-blocked': 'job', 'check-stale': 'job', 'check-reused': 'job', 'check-waived-in-engine': 'job',
  'no-tests-run': 'job', 'tests-unknown': 'job', 'tests-skipped': 'job', 'checklist-blocks': 'job', 'checklist-needs-evidence': 'job', 'checklist-contradiction': 'job',
  'skips-unreviewed': 'outside', 'skip-list-incomplete': 'job', 'skip-other-platform': 'job', 'skip-new': 'job', 'skip-affected': 'job', 'skip-unexplained': 'job',
  'advisory-not-run': null, 'wrong-producer': 'job', 'ci-missing': 'github', 'ci-pending': 'github', 'ci-not-successful': 'job', 'ci-base-unknown': 'outside',
  'ci-other-base': 'job', 'ci-retried': null, 'review-missing': 'reviewer', 'review-refused': 'job', 'review-inconclusive': 'reviewer', 'review-unanswered': 'reviewer', 'review-left-out': 'reviewer', 'review-stands': 'reviewer', 'person-required': 'approver',
  'not-fresh': 'reviewer', 'same-family': null, 'family-required': 'reviewer', 'family-unknown': null, 'read-only-review': null, 'verification-missing': 'verifier',
  'same-person': 'approver', 'approval-missing': 'owner', 'approval-refused': 'owner', 'changes-unknown': 'outside', 'decision-other-pull-request': null,
  'decision-other-commit': null, 'decision-ended': null, 'decision-unused': null, 'decision-other-policy': null, 'waiver-not-owner': null, 'waiver-no-check': null, 'waiver-not-allowed': null,
  'waiver-after-run': null, 'waiver-incomplete': null, 'waiver-refused': 'owner', waived: null
};

/** Who can act on it, by the first reason that keeps it open. */
export function whoCanAct({ id, source, reasons, suppliedBy }: VerificationRequirement): VerificationActor {
  const codes = reasons.map(({ code }) => code);
  // The pull request itself could not be read: no record of a job helps there.
  if (id === 'pull-request' && !codes.includes('pull-request-closed')) return 'outside';
  if (codes.includes('waiver-refused')) return 'owner';
  const code = codes.find((entry) => REASON_ACTORS[entry]);
  const actor = code && REASON_ACTORS[code] || 'outside';
  if (code === 'check-not-run' && source === 'engine' && suppliedBy) {
    // A paid or manual run needs the owner's yes, or their waiver.
    if (id.startsWith('live.')) return 'owner';
    if (!suppliedBy.includes('runner')) return 'reviewer';
  }
  if (actor === 'owner' && (id === 'approver' || id === 'approval:approver')) return 'approver';
  return id === 'independent-verification' ? 'verifier' : actor;
}

export interface TestTotals {
  run: number;
  skipped: number;
  /** Test checks that ran without saying how many tests, and those that have no run at all. */
  unknown: number;
  notRun: number;
}

/** Tests of the engine's own runs for this commit. What is not known is counted apart, never as zero. */
export function testTotals(view: VerificationView): TestTotals {
  const totals: TestTotals = { run: 0, skipped: 0, unknown: 0, notRun: 0 };
  for (const { hasTests, runs } of view.requirements) {
    if (!hasTests) continue;
    const own = runs.find(({ runner }) => runner.role === 'engine');
    if (!own) totals.notRun++;
    else if (own.tests.run === null || own.tests.skipped === null) totals.unknown++;
    else {
      totals.run += own.tests.run;
      totals.skipped += own.tests.skipped;
    }
  }
  return totals;
}

/** What became of one check of the policy for this commit. `again`: it has to run. `left-out`: no rule asks for it. */
export interface CheckUse {
  check: string;
  use: 'ran' | 'reused' | 'again' | 'left-out';
  why: string;
  /** The run that is reused. */
  from?: { head: string; at: number };
}

/** Both are off until the user switches them on. `reuse`: show which earlier results still hold. `limits`: the app's own reviews wait their turn and for a computer with room. */
export interface Tuning { reuse: boolean; limits: boolean }

/** One job's answer. `held`: why there is nothing to show. `uses`: only with `Tuning.reuse`, and never a reason to call something met. */
export type JobVerification = { view: VerificationView; at: number; uses?: CheckUse[] } | { held: string };
