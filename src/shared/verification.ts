/**
 * What exactly holds a change: the engine's raw outcome, the target's checklist, hosted CI and
 * people's decisions, side by side. Built by `src/main/verification/`; nothing here runs a check.
 */

export type CheckResult = 'passed' | 'failed' | 'error' | 'blocked' | 'stale' | 'waived' | 'pending' | 'skipped' | 'not-run';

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
  'check-not-run': 'This check has not run.',
  'check-failed': 'This check failed.',
  'check-error': 'This check could not finish.',
  'check-blocked': 'This check was blocked.',
  'check-stale': 'The result of this check is out of date.',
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
  'review-inconclusive': 'A review ended without a clear result.',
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
  /** What the engine itself reported for this check, unchanged. */
  engineStatus?: string;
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
