/**
 * Works out what is required for one change, what ran, and what is still open. Pure: it gets every
 * record as data, runs nothing and trusts nothing that is not bound to this exact commit.
 */
import type { z } from 'zod';
import type {
  CheckResult, CheckRun, Decision, RequirementSource, RequirementState, VerificationBinding, VerificationReason,
  VerificationReasonCode, VerificationRequirement, VerificationView
} from '../../shared/verification';
import type { PullRequestFacts } from './github';
import {
  canonicalJson, checklistSchema, checkRunSchema, decisionSchema, planSchema, policySchema, reportSchema, sha256, skipComparisonSchema,
  type CheckDefinition, type Checklist, type EngineCheck, type Plan, type Policy, type Report, type SkipComparison
} from './records';

/** A record file as found. `sha256` is of its bytes. */
export type RecordFile = { state: 'read'; value: unknown; sha256: string } | { state: 'missing' | 'unreadable' };

/** Read from the target branch, never from the change. */
export interface TrustedInputs {
  policy: unknown;
  policySha256: string;
  policyBlob: string;
  helperBlob: string | null;
}

export interface VerificationInput {
  repository: string;
  number: number;
  /** undefined: GitHub could not be read, or answered something else. */
  pullRequest: PullRequestFacts | undefined;
  /** The target branch now; GitHub's own base commit for a pull request can lag behind it. */
  targetTip: string | undefined;
  trusted: TrustedInputs | undefined;
  /** Files between merge base and head. */
  changedPaths: string[] | undefined;
  plan: RecordFile;
  report: RecordFile;
  checklist: RecordFile;
  /** Runs, decisions and skip comparisons the app recorded itself. */
  runs?: unknown[];
  decisions?: unknown[];
  skips?: unknown[];
  /** The app's own reviewers for this change. Each answers another question. `why`: it was not asked for this commit; `stands`: it passed this earlier one, which the app finds enough and the merge rules don't. */
  reviewers?: Array<{ name: string; why?: string; stands?: string }> | undefined;
  /** Holds only a person can name, such as "wait for me". Each needs its own approval. */
  holds?: Array<{ id: string; title: string }>;
  /** The repository or the user asks for more than the develop path does. */
  requireDifferentFamily?: boolean;
}

/** Named in `.vstack/merge.md` and `.vstack/develop.mjs`; a test keeps them equal. */
export const DEVELOP_RULES = {
  requiredCi: ['typecheck · test · build (ubuntu)'],
  ciWhenItRuns: ['Windows Builder lifecycle (offline)'],
  ciWorkflow: 'CI',
  advisoryWhenNotRun: ['live.electron', 'live.harness', 'live.pi-integration', 'live.vox-bot'],
  mixedSkips: /^offline\.(?:changed-tests(?:-2)?|full-[1-5])$/
};

const TEST_KINDS = new Set(['unit', 'regression', 'integration', 'negative', 'formal', 'fault']);
const ENGINE_RESULTS: Record<EngineCheck['status'], CheckResult> = {
  PASS: 'passed', FAIL: 'failed', ERROR: 'error', BLOCKED: 'blocked', STALE: 'stale', WAIVED: 'waived', NOT_RUN: 'not-run'
};
const ENGINE_REASONS: Record<Exclude<EngineCheck['status'], 'PASS'>, VerificationReasonCode> = {
  FAIL: 'check-failed', ERROR: 'check-error', BLOCKED: 'check-blocked', STALE: 'check-stale', WAIVED: 'check-waived-in-engine', NOT_RUN: 'check-not-run'
};
const RUN_REASONS: Partial<Record<CheckResult, VerificationReasonCode>> = {
  failed: 'check-failed', error: 'check-error', blocked: 'check-blocked', stale: 'check-stale', waived: 'check-waived-in-engine', unknown: 'check-unknown'
};
const UNKNOWN_ENVIRONMENT = { platform: null, arch: null, node: null };

const why = (code: VerificationReasonCode, detail?: string): VerificationReason => ({ code, ...(detail === undefined ? {} : { detail }) });

/** Engine text can quote local paths. */
const tidy = (text: string): string =>
  text.replace(/([a-z]:\\users\\|\/(?:home|users)\/)[^\\/\s"']+/gi, '$1…').replace(/\s+/g, ' ').trim().slice(0, 300);

const sameRepository = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function requirement(
  id: string, title: string, source: RequirementSource, state: RequirementState, reasons: VerificationReason[] = [],
  more: Partial<VerificationRequirement> = {}
): VerificationRequirement {
  return { id, title, source, state, runs: [], decisions: [], reasons, ...more };
}

/** One record is either usable or explains why it is not. */
type Checked<T> = { value?: T; reasons: VerificationReason[] };

function parseRecord<T>(file: RecordFile, schema: z.ZodType<T>, name: string): Checked<T> {
  if (file.state !== 'read') return { reasons: [why(file.state === 'missing' ? 'record-missing' : 'record-unreadable', name)] };
  const parsed = schema.safeParse(file.value);
  return parsed.success ? { value: parsed.data, reasons: [] } : { reasons: [why('record-malformed', name)] };
}

/** Policy, commit and patch of an engine record. */
function pinProblems(record: Plan | Report, name: string, pr: PullRequestFacts, trusted: TrustedInputs | undefined): VerificationReason[] {
  const { binding, policySource } = record;
  // Another base has another policy; saying so as well would only distract.
  if (binding.candidate !== pr.head || binding.base !== pr.base) return [why('record-stale', name)];
  if (record.profile !== 'project' || policySource.mode !== 'base' || policySource.path !== '.vstack/policy.json' ||
    (trusted && (binding.policySha256 !== trusted.policySha256 || (policySource.blob !== undefined && policySource.blob !== trusted.policyBlob)))) {
    return [why('policy-not-from-base', name)];
  }
  return [];
}

/** The plan has to use the base policy's own checks and may not leave out what its rules require. */
function planProblems(plan: Plan, policy: Policy): VerificationReason[] {
  const reasons = [...plan.violations, ...plan.errors, ...plan.reasons].map((item) => why('plan-problem', tidy(item.detail ?? item.code)));
  const defined = new Map(policy.checks.map((check) => [check.id, canonicalJson(check)]));
  const planned = new Set(plan.checks.map((check) => check.id));
  if (planned.size !== plan.checks.length || plan.checks.some((check) =>
    defined.get(check.id) !== canonicalJson({ ...check, requiresAttestation: undefined }))) reasons.push(why('policy-not-from-base', 'plan'));
  const rules = new Map([...policy.rules, policy.fallback].map((rule) => [rule.id, rule]));
  if (!plan.rules.length) reasons.push(why('record-incomplete', 'plan'));
  for (const { id } of plan.rules) {
    const rule = rules.get(id);
    if (!rule) reasons.push(why('policy-not-from-base', 'plan'));
    for (const check of rule?.require ?? []) if (!planned.has(check)) reasons.push(why('plan-incomplete', check));
  }
  return reasons;
}

function reportProblems(report: Report, plan: Plan | undefined): VerificationReason[] {
  if (!plan) return [];
  const same = (['base', 'candidate', 'patchId', 'policySha256', 'taskSha256'] as const).every((key) => report.binding[key] === plan.binding[key]);
  if (!same) return [why('record-mismatch', 'verification report')];
  const ids = new Set(report.checks.map((check) => check.id));
  if (ids.size !== report.checks.length || ids.size !== plan.checks.length || plan.checks.some((check) => !ids.has(check.id))) {
    return [why('record-incomplete', 'verification report')];
  }
  return [];
}

function checklistProblems(list: Checklist, input: VerificationInput, pr: PullRequestFacts): VerificationReason[] {
  const reasons: VerificationReason[] = [];
  const { output } = list;
  if (output.baseRefName !== pr.baseBranch || output.headRefName !== pr.headBranch || output.baseRefOid !== pr.base || output.headRefOid !== pr.head) {
    reasons.push(why('record-stale', 'develop checklist'));
  }
  if (input.trusted && list.helperBlob !== input.trusted.helperBlob) reasons.push(why('helper-not-from-base'));
  if (input.plan.state !== 'read' || input.report.state !== 'read' ||
    list.planSha256 !== input.plan.sha256 || list.reportSha256 !== input.report.sha256) reasons.push(why('record-mismatch', 'develop checklist'));
  return reasons;
}

/** The engine took it over from an earlier report. It didn't run for this commit. */
const isCarried = ({ source, carriedFrom }: EngineCheck): boolean => source === 'carried' || carriedFrom !== undefined;

/** Tests that counted; the engine calls this `pass` and `fail`. */
function engineRun(check: EngineCheck, report: Report, pr: PullRequestFacts): CheckRun {
  const { counts, log } = check;
  const { base, candidate, patchId, policySha256, taskSha256 } = report.binding;
  return {
    schemaVersion: 1,
    id: `engine:${check.id}:${report.finishedAt}`,
    check: check.id,
    binding: { repository: pr.repository, pullRequest: pr.number, base, head: candidate, patchId, policySha256, taskSha256 },
    runner: { role: 'engine', name: `vstack ${report.vstack ?? ''}`.trim() },
    environment: { platform: report.runtime.platform, arch: report.runtime.arch ?? null, node: report.runtime.node ?? null },
    tests: {
      expected: counts?.tests ?? null, run: counts ? counts.pass + counts.fail : null, skipped: counts?.skipped ?? null, failed: counts?.fail ?? null
    },
    result: ENGINE_RESULTS[check.status],
    // The report doesn't say when a result it took over was made.
    startedAt: isCarried(check) ? null : report.startedAt,
    finishedAt: isCarried(check) ? null : report.finishedAt,
    artifacts: log?.sha256 ? [{ name: 'Log', sha256: log.sha256 }] : [],
    cost: { durationMs: check.durationMs ?? null, usd: null }
  };
}

/** The engine's FAIL when nothing failed: it counts a run with a skipped test as incomplete. The same test as in `develop.mjs`. */
function failedOnlyBySkips({ source, status, reason, exitCode, signal, counts }: EngineCheck): boolean {
  return source === 'run' && status === 'FAIL' && reason === 'MISSING_OR_INCOMPLETE_TEST_SUMMARY' && exitCode === 0 && !signal && counts !== undefined &&
    counts.pass > 0 && counts.skipped > 0 && counts.tests === counts.pass + counts.skipped && !counts.fail && !counts.cancelled && !counts.todo;
}

/** Did enough really run? */
function testProblems(run: CheckRun, needsTests: boolean): VerificationReason[] {
  const { run: ran, skipped, failed } = run.tests;
  if (ran === 0) return [why('no-tests-run')];
  if (failed) return [why('check-failed')];
  if (!needsTests) return [];
  if (ran === null || skipped === null) return [why('tests-unknown')];
  return skipped ? [why('tests-skipped', String(skipped))] : [];
}

/** Why a supplied run is not proof for this change. Empty means it is. */
function runProblems(run: CheckRun, target: VerificationBinding, roles: readonly string[], needsTests: boolean): VerificationReason[] {
  const { binding } = run;
  if (!sameRepository(binding.repository, target.repository) || binding.pullRequest !== target.pullRequest) return [why('record-foreign', 'result')];
  if (binding.head !== target.head || binding.base !== target.base) return [why('record-stale', 'result')];
  if (!target.patchId || (['patchId', 'policySha256', 'taskSha256'] as const).some((key) => binding[key] !== target[key])) {
    return [why('record-mismatch', 'result')];
  }
  if (!roles.includes(run.runner.role)) return [why('wrong-producer', run.runner.name)];
  if (!run.environment.platform) return [why('environment-unknown')];
  if (run.result !== 'passed') return [why(RUN_REASONS[run.result] ?? 'check-not-run')];
  return testProblems(run, needsTests);
}

function skipProblems(check: EngineCheck, comparisons: SkipComparison[], report: Report, reportSha256: string, pr: PullRequestFacts,
  changedPaths: string[] | undefined): VerificationReason[] {
  const own = comparisons.filter((item) => item.check === check.id && sameRepository(item.repository, pr.repository) && item.pullRequest === pr.number &&
    item.head === pr.head && item.base === pr.base && item.reportSha256 === reportSha256);
  const comparison = own.at(-1);
  if (!comparison) return [why('skips-unreviewed')];
  if (!changedPaths) return [why('changes-unknown')];
  const { platform } = report.runtime;
  if (comparison.platform !== platform || comparison.baseline.platform !== platform) return [why('skip-other-platform')];
  const key = (test: { file: string; name: string; condition: string }): string => JSON.stringify([test.file, test.name, test.condition]);
  if (new Set(comparison.skipped.map(key)).size !== check.counts?.skipped || comparison.skipped.length !== check.counts.skipped) return [why('skip-list-incomplete')];
  const baseline = new Set(comparison.baseline.skipped.map(key));
  const changed = new Set(changedPaths);
  return comparison.skipped.flatMap((test) =>
    changed.has(test.file) ? [why('skip-affected', test.name)]
      : !baseline.has(key(test)) ? [why('skip-new', test.name)]
        : !test.explanation?.trim() ? [why('skip-unexplained', test.name)] : []);
}

/** Problems every kind of decision can have. */
function decisionProblems(decision: Decision, pr: PullRequestFacts, trusted: TrustedInputs | undefined): VerificationReason[] {
  const { subject } = decision;
  const reasons: VerificationReason[] = [];
  if (!sameRepository(subject.repository, pr.repository) || subject.pullRequest !== pr.number) reasons.push(why('decision-other-pull-request'));
  else if (subject.head !== pr.head) reasons.push(why('decision-other-commit'));
  if (decision.ended) reasons.push(why('decision-ended', decision.ended.why));
  if (decision.policySha256 && decision.policySha256 !== trusted?.policySha256) reasons.push(why('decision-other-policy'));
  return reasons;
}

function waiverProblems(decision: Decision, check: CheckDefinition | undefined, engine: EngineCheck | undefined): VerificationReason[] {
  const reasons: VerificationReason[] = [];
  if (decision.who.kind !== 'person' || decision.who.role !== 'owner') reasons.push(why('waiver-not-owner'));
  if (!check) return [...reasons, why('waiver-no-check')];
  // The owner's waiver is only for manual live checks, whatever else the engine could waive.
  if (!check.waivable || !check.id.startsWith('live.')) reasons.push(why('waiver-not-allowed'));
  if (engine?.status !== 'NOT_RUN') reasons.push(why('waiver-after-run'));
  // A refusal needs no reason: it leaves the check as it is.
  if (decision.outcome === 'given' && (!decision.reason?.trim() || !decision.risk?.trim())) reasons.push(why('waiver-incomplete'));
  return reasons;
}

/** The newest answer of each person or session decides; order in the list breaks a tie. */
function latestByPerson(decisions: Decision[]): Decision[] {
  const latest = new Map<string, Decision>();
  for (const decision of [...decisions].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    const key = `${decision.who.kind}:${decision.who.name}`;
    latest.delete(key);
    latest.set(key, decision);
  }
  return [...latest.values()];
}

function parseAll<T>(values: unknown[] | undefined, schema: z.ZodType<T>): { items: T[]; broken: number } {
  const items: T[] = [];
  let broken = 0;
  for (const value of values ?? []) {
    const parsed = schema.safeParse(value);
    if (parsed.success) items.push(parsed.data);
    else broken++;
  }
  return { items, broken };
}

export function evaluateVerification(input: VerificationInput): VerificationView {
  const { trusted } = input;
  const answer = input.pullRequest;
  const pr = answer && sameRepository(answer.repository, input.repository) && answer.number === input.number ? answer : undefined;
  const requirements: VerificationRequirement[] = [];
  const add = (item: VerificationRequirement): void => { requirements.push(item); };

  const policy = trusted && policySchema.safeParse(trusted.policy).data;
  const planRecord = parseRecord(input.plan, planSchema, 'plan');
  const reportRecord = parseRecord(input.report, reportSchema, 'verification report');
  const listRecord = parseRecord(input.checklist, checklistSchema, 'develop checklist');

  const view: VerificationView = {
    subject: {
      repository: input.repository, pullRequest: input.number, baseBranch: pr?.baseBranch ?? null, headBranch: pr?.headBranch ?? null,
      base: pr?.base ?? null, head: pr?.head ?? null, draft: pr?.draft ?? null
    },
    trusted: { policySha256: trusted?.policySha256 ?? null, helperBlob: trusted?.helperBlob ?? null },
    engine: {
      outcome: reportRecord.value?.outcome ?? null,
      current: false,
      level: reportRecord.value?.level ?? planRecord.value?.level ?? null,
      version: reportRecord.value?.vstack ?? null,
      environment: reportRecord.value
        ? { platform: reportRecord.value.runtime.platform, arch: reportRecord.value.runtime.arch ?? null, node: reportRecord.value.runtime.node ?? null }
        : UNKNOWN_ENVIRONMENT,
      reasons: (reportRecord.value?.reasons ?? []).map(({ code, check, detail }) => ({
        code, ...(check ? { check } : {}), ...(detail ? { detail: tidy(detail) } : {})
      }))
    },
    checklist: {
      result: listRecord.value ? (['clear', 'blocked', 'evidence-needed'] as const)[listRecord.value.exitCode] : null,
      current: false,
      blocked: (listRecord.value?.output.blocked ?? []).map(tidy),
      evidence: (listRecord.value?.output.evidence ?? []).map(tidy),
      advisory: (listRecord.value?.output.advisory ?? []).map(tidy)
    },
    develop: 'held',
    requirements,
    decisions: []
  };
  if (!pr) {
    add(requirement('pull-request', 'Pull request', 'records', 'open', [why(answer ? 'record-foreign' : 'record-unreadable', 'pull request')]));
    return view;
  }

  if (!pr.open) add(requirement('pull-request', 'Pull request', 'records', 'open', [why('pull-request-closed')]));
  const develop = pr.baseBranch === 'develop' && pr.headBranch !== 'master' && !/(?:^|\/)sync-v\d+\.\d+\.\d+/.test(pr.headBranch) &&
    !pr.headBranch.startsWith('release-please--');
  if (!develop) {
    view.develop = 'not-applicable';
    add(requirement('target', 'Target branch', 'policy', 'open', [why('strict-target', pr.baseBranch === 'develop' ? pr.headBranch : pr.baseBranch)]));
  }
  if (input.targetTip !== pr.base) {
    add(requirement('target-tip', 'Up to date with the target branch', 'records', 'open',
      [input.targetTip ? why('target-moved', input.targetTip.slice(0, 8)) : why('target-unknown')]));
  }

  // 1. Policy, plan and report.
  if (!trusted || !policy) add(requirement('policy', 'Policy of the target branch', 'policy', 'open', [why('policy-unreadable')]));
  const planReasons = [...planRecord.reasons];
  if (planRecord.value) {
    planReasons.push(...pinProblems(planRecord.value, 'plan', pr, trusted));
    if (policy && !planReasons.length) planReasons.push(...planProblems(planRecord.value, policy));
  }
  // Without the base's policy nobody can say whether the plan asks for enough.
  const plan = policy && !planReasons.length ? planRecord.value : undefined;
  add(requirement('plan', 'Verification plan', 'records', plan ? 'met' : 'open', plan || planReasons.length ? planReasons : [why('policy-unreadable')]));

  const reportReasons = [...reportRecord.reasons];
  if (reportRecord.value) {
    reportReasons.push(...pinProblems(reportRecord.value, 'verification report', pr, trusted));
    if (!reportReasons.length) reportReasons.push(...reportProblems(reportRecord.value, planRecord.value));
  }
  const report = plan && !reportReasons.length ? reportRecord.value : undefined;
  view.engine.current = report !== undefined;
  add(requirement('report', 'Verification report', 'records', report ? 'met' : 'open', report || reportReasons.length ? reportReasons : [why('record-mismatch', 'verification report')]));

  // 2. The checklist, which only exists for ordinary pull requests into develop.
  let list: Checklist | undefined;
  if (develop) {
    const reasons = [...listRecord.reasons, ...(listRecord.value ? checklistProblems(listRecord.value, input, pr) : [])];
    if (!reasons.length && !trusted) reasons.push(why('policy-unreadable'));
    if (!reasons.length && !report) reasons.push(why('record-mismatch', 'develop checklist'));
    list = reasons.length ? undefined : listRecord.value;
    view.checklist.current = list !== undefined;
    add(requirement('checklist', 'Develop checklist', 'checklist', list ? 'met' : 'open', reasons));
  }

  const target: VerificationBinding = {
    repository: pr.repository, pullRequest: pr.number, base: pr.base, head: pr.head,
    patchId: plan?.binding.patchId ?? null, policySha256: plan?.binding.policySha256 ?? null, taskSha256: plan?.binding.taskSha256 ?? null
  };
  const suppliedRuns = parseAll(input.runs, checkRunSchema);
  const suppliedDecisions = parseAll(input.decisions, decisionSchema);
  const suppliedSkips = parseAll(input.skips, skipComparisonSchema);
  for (const [id, title, broken] of [
    ['records-runs', 'recorded check result', suppliedRuns.broken], ['records-decisions', 'recorded decision', suppliedDecisions.broken],
    ['records-skips', 'comparison of skipped tests', suppliedSkips.broken]
  ] as const) if (broken) add(requirement(id, 'Recorded evidence', 'records', 'open', [why('record-malformed', title)]));

  // 3. Decisions: assessed once, then used where they apply.
  const engineChecks = new Map((report?.checks ?? []).map((check) => [check.id, check]));
  const definitions = new Map((plan?.checks ?? []).map((check) => [check.id, check]));
  const all = [...pr.decisions, ...suppliedDecisions.items];
  const usable: Decision[] = [];
  const said: Decision[] = [];
  const isYes = (decision: Decision): boolean => decision.outcome === 'given' && usable.includes(decision);
  const isNo = (decision: Decision): boolean => decision.outcome === 'refused' && usable.includes(decision);
  for (const decision of all) {
    const reasons = decisionProblems(decision, pr, trusted);
    if (decision.kind === 'waiver') {
      const id = decision.subject.check ?? '';
      reasons.push(...waiverProblems(decision, definitions.get(id), engineChecks.get(id)));
    }
    if (!reasons.length) usable.push(decision);
    // Unclear, incomplete or taken back is no yes, but it is this person's newest answer and ends an earlier one.
    if (reasons.every(({ code }) => code === 'decision-ended' || code === 'waiver-incomplete')) said.push(decision);
    if (decision.outcome === 'inconclusive') reasons.push(why('review-inconclusive'));
    view.decisions.push({ decision, counts: !reasons.length, reasons });
  }
  /** What each person says now about one question. What they said before is shown as over. */
  const answersNow = (question: Decision[]): Decision[] => {
    const now = latestByPerson(question);
    for (const entry of view.decisions) if (entry.counts && question.includes(entry.decision) && !now.includes(entry.decision)) {
      entry.counts = false;
      entry.reasons.push(why('decision-ended', `${entry.decision.who.name} answered again later`));
    }
    return now;
  };

  // 4. Every check of the plan.
  const blocked = new Set(list?.output.blocked);
  const evidence = new Set(list?.output.evidence);
  const advisory = new Set(list?.output.advisory);
  const mentioned = new Set<string>();
  for (const check of plan?.checks ?? []) {
    const engine = engineChecks.get(check.id);
    const item = requirement(check.id, typeof check.description === 'string' ? check.description : check.id, 'engine', 'open', [], {
      hasTests: check.source === 'run' ? check.report !== undefined && check.report !== 'exit' : check.kinds.some((kind) => TEST_KINDS.has(kind)),
      ...(check.attestedBy ? { suppliedBy: check.attestedBy } : {})
    });
    add(item);
    if (!engine || !report || input.report.state !== 'read') { item.reasons.push(why('check-not-run')); continue; }
    item.engineStatus = engine.status;
    if (failedOnlyBySkips(engine)) item.onlySkips = true;
    const own = engineRun(engine, report, pr);
    if (engine.status !== 'NOT_RUN') item.runs.push(own);
    const mixed = `${check.id}: review ${engine.counts?.skipped ?? 0} skips against base`;
    for (const text of [check.id, mixed]) mentioned.add(text);

    if (engine.status === 'PASS') {
      if (blocked.has(check.id)) item.reasons.push(why('checklist-blocks', check.id));
      else item.reasons.push(...testProblems(own, check.report !== undefined && check.report !== 'exit'));
      if (isCarried(engine)) item.reasons.push(why('check-reused', engine.carriedFrom?.slice(0, 8)));
      if (engine.exitCode) item.reasons.push(why('check-failed'));
      if (engine.counts?.cancelled || engine.counts?.todo) item.reasons.push(why('record-incomplete', 'result'));
      if (!engine.definitionSha256 || !engine.inputsSha256) item.reasons.push(why('record-incomplete', 'result'));
      else if (engine.definitionSha256 !== sha256(canonicalJson({ ...check, requiresAttestation: undefined }))) item.reasons.push(why('record-mismatch', 'result'));
      if (!item.reasons.length) item.state = 'met';
      continue;
    }
    const engineReason = why(ENGINE_REASONS[engine.status]);
    if (list && !blocked.has(check.id) && !evidence.has(check.id) && !evidence.has(mixed) && !advisory.has(check.id)) {
      item.reasons.push(engineReason, why('checklist-contradiction', check.id));
      continue;
    }
    if (list && evidence.has(mixed) && !blocked.has(check.id) && engine.status === 'FAIL' && DEVELOP_RULES.mixedSkips.test(check.id)) {
      // The engine's FAIL stays visible; only the develop decision accepts reviewed skips.
      item.reasons.push(...(own.tests.run === 0 ? [why('no-tests-run')] : engine.exitCode !== 0 || own.tests.failed ? [why('check-failed')]
        : skipProblems(engine, suppliedSkips.items, report, input.report.sha256, pr, input.changedPaths)));
      if (!item.reasons.length) { item.state = 'met'; item.reasons.push(why('tests-skipped', String(own.tests.skipped))); }
      continue;
    }
    if (engine.status !== 'NOT_RUN' || blocked.has(check.id)) {
      item.reasons.push(engineReason);
      if (blocked.has(check.id)) item.reasons.push(why('checklist-blocks', check.id));
      continue;
    }

    // Not run by the engine: other evidence, a waiver, or a note that develop does not need it.
    const roles = check.attestedBy ?? ['runner'];
    const needsTests = check.kinds.some((kind) => TEST_KINDS.has(kind));
    const runs = suppliedRuns.items.filter((run) => run.check === check.id);
    const judged = runs.map((run) => ({ run, reasons: runProblems(run, target, roles, needsTests) }));
    item.runs.push(...runs);
    // An actual failure on this commit counts, even beside a pass.
    const failed = judged.find(({ reasons }) => reasons.some(({ code }) => code === 'check-failed' || code === 'check-error'));
    const reviews = needsTests ? [] : answersNow(said.filter((decision) => decision.kind === 'review' && decision.subject.check === check.id &&
      (roles.includes(decision.who.role) || (decision.who.role === 'owner' && roles.includes('approver'))) &&
      (decision.who.kind === 'person' || (decision.independence?.fresh === true && agentReviewer(plan)))));
    const refused = reviews.find(isNo);
    const given = reviews.filter(isYes);
    // The owner's newest answer decides, whether it is yes or no.
    const answers = said.filter((decision) => decision.kind === 'waiver' && decision.subject.check === check.id)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const waiver = answers.pop();
    for (const entry of view.decisions) if (entry.counts && answers.includes(entry.decision)) {
      entry.counts = false;
      entry.reasons.push(why('decision-ended', 'the owner decided again later'));
    }
    if (failed) item.reasons.push(...failed.reasons);
    else if (refused) item.reasons.push(why('review-refused', refused.who.name));
    else if (judged.some(({ reasons }) => !reasons.length) || given.length) {
      item.state = 'met';
      item.decisions.push(...given.map((decision) => decision.id));
    } else if (waiver && isNo(waiver)) {
      item.decisions.push(waiver.id);
      item.reasons.push(engineReason, why('waiver-refused', waiver.who.name));
    } else if (waiver && isYes(waiver) && develop) {
      item.state = 'waived';
      item.decisions.push(waiver.id);
      item.reasons.push(why('waived', waiver.who.name));
    } else if (list && advisory.has(check.id) && DEVELOP_RULES.advisoryWhenNotRun.includes(check.id)) {
      item.state = 'advisory';
      item.reasons.push(why('advisory-not-run'));
    } else item.reasons.push(engineReason, ...judged.flatMap(({ reasons }) => reasons));
  }

  // 5. Checklist lines that are about no single check. Reviews and approvals are listed under people.
  const people = new Set((report?.reasons ?? []).filter(({ code }) => code === 'REVIEW_MISSING' || (code === 'APPROVAL_MISSING' && plan?.approvals.length))
    .map(({ code, detail }) => detail ?? code));
  for (const text of blocked) if (!mentioned.has(text)) {
    add(requirement(`checklist:${tidy(text)}`, 'Develop checklist', 'checklist', 'open', [why('checklist-blocks', tidy(text))]));
  }
  for (const text of evidence) if (!mentioned.has(text) && !people.has(text)) {
    add(requirement(`checklist:${tidy(text)}`, 'Develop checklist', 'checklist', 'open', [why('checklist-needs-evidence', tidy(text))]));
  }
  if (list && report) {
    const unexplained = report.reasons.filter(({ code, check, detail }) => !(check && definitions.has(check) && code.startsWith('CHECK_')) &&
      code !== 'UNSIGNED_REPORT' && !blocked.has(detail ?? code) && !evidence.has(detail ?? code));
    for (const { code, detail } of unexplained) {
      add(requirement(`engine:${code}`, 'Verification report', 'engine', 'open', [why('checklist-contradiction', tidy(detail ?? code))]));
    }
  }

  // 6. Hosted CI at this head.
  for (const name of [...DEVELOP_RULES.requiredCi, ...DEVELOP_RULES.ciWhenItRuns]) {
    const runs = pr.hosted.filter(({ workflow, run }) => workflow === DEVELOP_RULES.ciWorkflow && run.check === name).map(({ run }) => run)
      .sort((a, b) => Date.parse(a.startedAt ?? '9999-12-31') - Date.parse(b.startedAt ?? '9999-12-31'));
    const latest = runs.at(-1);
    if (!latest && DEVELOP_RULES.ciWhenItRuns.includes(name)) continue;
    const item = requirement(`ci:${name}`, name, 'ci', 'open', [], { runs });
    add(item);
    if (!latest) item.reasons.push(why('ci-missing'));
    else if (latest.result === 'pending') item.reasons.push(why('ci-pending'));
    else if (latest.result !== 'passed') item.reasons.push(why('ci-not-successful', latest.result));
    else if (!latest.binding.base || !input.targetTip) item.reasons.push(why('ci-base-unknown'));
    else if (latest.binding.base !== input.targetTip) item.reasons.push(why('ci-other-base'));
    else {
      item.state = 'met';
      if (runs.some((run) => run !== latest && run.result !== 'passed')) item.reasons.push(why('ci-retried'));
    }
  }

  // 7. People: review, independent proof, approvals and holds.
  const differentFamily = input.requireDifferentFamily === true || !develop;
  const agentAllowed = agentReviewer(plan);
  // GitHub keeps a request for changes standing after a push until that person answers again.
  const standing = latestByPerson(all.filter((decision) => decision.kind === 'review' && !decision.subject.check &&
    decision.who.role !== 'other' && (said.includes(decision) || (decision.outcome === 'inconclusive' && !decision.ended) ||
      (!decision.ended && decision.source.kind === 'github-review' && decision.outcome === 'refused' && decision.subject.pullRequest === pr.number &&
        sameRepository(decision.subject.repository, pr.repository)))));
  const review = requirement('review', 'Independent review', 'people', 'open');
  add(review);
  for (const decision of standing) {
    const { who, independence } = decision;
    const family = independence?.family ?? 'unknown';
    const problems: VerificationReason[] = [];
    if (decision.ended) problems.push(why('review-missing'), why('decision-ended', decision.ended.why));
    else if (decision.outcome === 'refused') problems.push(why('review-refused', who.name));
    else if (decision.outcome === 'inconclusive') problems.push(...decisionProblems(decision, pr, trusted), why('review-inconclusive'));
    else if (who.kind === 'agent') {
      if (!agentAllowed) problems.push(why('person-required'));
      if (independence?.fresh !== true) problems.push(why('not-fresh'));
      if (family === 'same') review.reasons.push(why('same-family'));
      if (family === 'unknown') review.reasons.push(why('family-unknown'));
      if (differentFamily && family !== 'different') problems.push(why('family-required'));
    }
    if (problems.length) review.reasons.push(...problems);
    else review.decisions.push(decision.id);
  }
  if (!standing.length) review.reasons.push(why('review-missing'));
  // The app's reviewers each answer another question, so a yes of one does not make up for one that gave none.
  const ofApp = new Map((input.reviewers ?? []).map((reviewer) => [reviewer.name, reviewer]));
  for (const { kind, source, subject, who } of all) if (kind === 'review' && source.kind === 'app' && !subject.check && !ofApp.has(who.name)) ofApp.set(who.name, { name: who.name });
  let silent = false;
  for (const { name, why: left, stands } of ofApp.values()) {
    const answer = standing.find((decision) => decision.source.kind === 'app' && decision.who.name === name && (isYes(decision) || isNo(decision)));
    if (!answer) silent = true;
    if (!answer && left && stands) review.reasons.push(why('review-stands', `${name}: passed for commit ${stands.slice(0, 8)}. ${left} Press Review on the job’s card to have it look at this commit.`));
    else if (!answer && left) review.reasons.push(why('review-left-out', `${name}: ${left}`));
    else if (!answer && review.decisions.length) review.reasons.push(why('review-unanswered', name));
  }
  // Somebody else's yes is about the whole change and needs none of them.
  const complete = !silent || standing.some((decision) => decision.source.kind !== 'app' && review.decisions.includes(decision.id));
  if (review.decisions.length && complete && !standing.some((decision) => decision.outcome === 'refused' && !decision.ended)) review.state = 'met';

  const proofRuns = suppliedRuns.items.filter((run) => run.check === 'independent-verification');
  const proof = proofRuns.map((run) => runProblems(run, target, ['verifier'], true));
  const proven = proof.some((reasons) => !reasons.length) && !proof.some((reasons) => reasons.some(({ code }) => code === 'check-failed'));
  add(requirement('independent-verification', 'Independent verification', 'people', proven ? 'met' : 'open', proven ? [] : [
    ...(proof.length ? proof.flat() : [why('verification-missing')]),
    ...(review.decisions.length ? [why('read-only-review')] : [])
  ], { runs: proofRuns }));

  const approval = (id: string, title: string, roles: string[], notBy: string[] = []): void => {
    const answers = answersNow(said.filter((decision) => decision.kind === 'approval' && decision.subject.hold === id));
    const refused = answers.find(isNo);
    const allowed = answers.filter((decision) => isYes(decision) && decision.who.kind === 'person' && roles.includes(decision.who.role));
    const given = allowed.find((decision) => !notBy.includes(decision.who.name));
    if (given && !refused) add(requirement(id, title, 'people', 'met', [], { decisions: [given.id] }));
    else add(requirement(id, title, 'people', 'open', [refused ? why('approval-refused', refused.who.name)
      : allowed.length ? why('same-person') : why('approval-missing')]));
  };
  const reviewers = standing.filter((decision) => review.decisions.includes(decision.id)).map((decision) => decision.who.name);
  if (plan?.reviews.some(({ role }) => role === 'approver')) approval('approver', 'Approval by a second person', ['owner', 'approver'], reviewers);
  for (const role of plan?.approvals ?? []) approval(`approval:${role}`, `Approval: ${role}`, role === 'approver' ? ['owner', 'approver'] : ['owner']);
  const paths = input.changedPaths;
  if (!paths) add(requirement('changed-files', 'Changed files', 'records', 'open', [why('changes-unknown')]));
  if (paths?.some((file) => file.startsWith('.vstack/'))) approval('hold:policy', 'Change to the verification policy', ['owner']);
  if (paths?.some((file) => file.startsWith('.github/'))) approval('hold:workflows', 'Change to hosted CI or release workflows', ['owner']);
  if (definitions.has('attested.security')) approval('hold:security', 'Change to a security boundary', ['owner']);
  for (const hold of input.holds ?? []) approval(hold.id, hold.title, ['owner']);

  // A yes that settles no item is not called one that counts.
  const used = new Set(requirements.flatMap(({ decisions, state }) => (state === 'open' ? [] : decisions)));
  for (const entry of view.decisions) if (entry.counts && entry.decision.outcome === 'given' && !used.has(entry.decision.id)) {
    entry.counts = false;
    entry.reasons.push(why('decision-unused'));
  }

  if (develop && !requirements.some((item) => item.state === 'open')) view.develop = 'ready';
  return view;
}

const agentReviewer = (plan: Plan | undefined): boolean =>
  plan !== undefined && plan.reviews.every(({ role, agentAllowed }) => role !== 'reviewer' || agentAllowed);
