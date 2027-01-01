import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEVELOP_RULES, evaluateVerification, type RecordFile, type VerificationInput } from '../src/main/verification/evaluate';
import { parsePullRequest } from '../src/main/verification/github';
import { canonicalJson, policySchema, sha256 } from '../src/main/verification/records';
import { openRequirements, verificationReasonText, type CheckRun, type Decision, type VerificationView } from '../src/shared/verification';

// The repository's own policy and helper: if either changes its rules, these tests notice.
const overlay = path.resolve(__dirname, '../.vstack');
const policyText = readFileSync(path.join(overlay, 'policy.json'), 'utf8');
const policy = policySchema.parse(JSON.parse(policyText));
const { developChecklist } = await import(/* @vite-ignore */ pathToFileURL(path.join(overlay, 'develop.mjs')).href) as {
  developChecklist(pr: unknown, plan: unknown, report: unknown): { blocked: string[]; evidence: string[]; advisory: string[] };
};

const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const old = 'c'.repeat(40);
const helperBlob = 'd'.repeat(40);
const policyBlob = 'e'.repeat(40);
const repository = 'example/app';
const number = 7;
const at = '2026-12-30T10:00:00Z';
const later = '2026-12-30T11:00:00Z';
const gate = 'typecheck · test · build (ubuntu)';
const pins = { base, candidate: head, patchId: 'patch', policySha256: sha256(policyText), taskSha256: 'f'.repeat(64) };
const binding = { repository, pullRequest: number, base, head, patchId: 'patch', policySha256: pins.policySha256, taskSha256: pins.taskSha256 };

type Json = Record<string, unknown>;
const file = (value: unknown): RecordFile => ({ state: 'read', value, sha256: sha256(JSON.stringify(value)) });
const definition = (id: string) => policy.checks.find((check) => check.id === id)!;

function engineCheck(id: string, over: Json = {}): Json {
  const check = definition(id);
  const counted = check.report === 'junit';
  return {
    id, kinds: check.kinds, source: check.source, definitionSha256: sha256(canonicalJson(check)), inputsSha256: '1'.repeat(64),
    ...(check.source === 'attested' ? { status: 'NOT_RUN' } : {
      status: 'PASS', exitCode: 0, signal: null, durationMs: 5,
      ...(counted ? { counts: { tests: 5, pass: 5, fail: 0, skipped: 0, cancelled: 0, todo: 0 } } : {})
    }),
    ...over
  };
}

const hosted = (over: Json = {}): Json => ({
  __typename: 'CheckRun', name: gate, workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: at, completedAt: later,
  detailsUrl: 'https://github.com/example/app/actions/runs/1/job/1', ...over
});
const github = (over: Json = {}): Json => ({
  number, url: `https://github.com/${repository}/pull/${number}`, state: 'OPEN', isDraft: false, baseRefName: 'develop', headRefName: 'feature',
  baseRefOid: base, headRefOid: head, statusCheckRollup: [hosted()], comments: [], reviews: [], ...over
});
const facts = (over: Json = {}, tested = base) =>
  parsePullRequest(github(over), { 'https://github.com/example/app/actions/runs/1/job/1': tested, 'https://github.com/example/app/actions/runs/2/job/2': tested });

const run = (check: string, over: Partial<CheckRun> = {}): CheckRun => ({
  schemaVersion: 1, id: `run:${check}`, check, binding, runner: { role: 'runner', name: 'local' },
  environment: { platform: 'win32', arch: 'x64', node: 'v22' }, tests: { expected: 3, run: 3, skipped: 0, failed: 0 }, result: 'passed',
  startedAt: at, finishedAt: later, artifacts: [], cost: { durationMs: 1, usd: null }, ...over
});
const decision = (over: Partial<Decision> = {}): Decision => ({
  schemaVersion: 1, id: 'review', kind: 'review', subject: { repository, pullRequest: number, head }, policySha256: null,
  who: { name: 'review session', kind: 'agent', role: 'reviewer' }, source: { kind: 'app' }, outcome: 'given',
  independence: { fresh: true, readOnly: true, family: 'same' }, reason: null, risk: null, limits: [], at, ...over
});
const verifier = run('independent-verification', { runner: { role: 'verifier', name: 'verifier session' } });

interface Scenario {
  ids?: string[];
  checks?: Record<string, Json>;
  plan?: Json;
  report?: Json;
  checklist?: Json;
  input?: Partial<VerificationInput>;
}

/** A change on which everything holds, unless a test says otherwise. */
function scenario({ ids = ['static.lint', 'offline.changed-tests'], checks = {}, plan = {}, report = {}, checklist = {}, input = {} }: Scenario = {}): VerificationInput {
  const results = ids.map((id) => engineCheck(id, checks[id]));
  const common = { schemaVersion: 2, vstack: '0.3.0', profile: 'project', binding: pins, level: 'V1', policySource: { mode: 'base', path: '.vstack/policy.json', blob: policyBlob } };
  // `prose` requires only review.prose, so it is no rule of these made-up plans.
  const thePlan: Json = {
    ...common, checks: ids.map(definition), rules: [{ id: 'rule', require: ids }], approvals: [], reviews: [{ role: 'reviewer', agentAllowed: true }],
    violations: [], errors: [], reasons: [], ...plan
  };
  const failing = results.filter(({ status }) => status !== 'PASS');
  const theReport: Json = {
    ...common, runtime: { node: 'v22', platform: 'win32', arch: 'x64' }, startedAt: at, finishedAt: later,
    outcome: failing.some(({ status }) => status === 'FAIL') ? 'FAIL' : failing.length ? 'BLOCKED' : 'PASS', checks: results,
    reasons: failing.map(({ id, status }) => ({ code: status === 'FAIL' ? 'CHECK_FAILED' : 'CHECK_NOT_RUN', check: id, detail: `${String(id)}: ${String(status)}` })), ...report
  };
  const output = developChecklist({ baseRefName: 'develop', headRefName: 'feature', baseRefOid: base, headRefOid: head }, thePlan, theReport);
  const planFile = file(thePlan);
  const reportFile = file(theReport);
  return {
    repository, number, pullRequest: facts(), targetTip: base,
    trusted: { policy: { ...policy, rules: [...policy.rules, { id: 'rule', require: ids }] }, policySha256: pins.policySha256, policyBlob, helperBlob },
    changedPaths: ['src/a.ts'], plan: planFile, report: reportFile,
    checklist: file({
      schemaVersion: 1, helperBlob, planSha256: planFile.state === 'read' && planFile.sha256, reportSha256: reportFile.state === 'read' && reportFile.sha256,
      exitCode: output.blocked.length ? 1 : output.evidence.length ? 2 : 0,
      output: { baseRefName: 'develop', headRefName: 'feature', baseRefOid: base, headRefOid: head, ...output }, ...checklist
    }),
    runs: [verifier], decisions: [decision()], ...input
  };
}

const see = (options?: Scenario): VerificationView => evaluateVerification(scenario(options));
const open = (view: VerificationView): Record<string, string[]> =>
  Object.fromEntries(openRequirements(view).map(({ id, reasons }) => [id, reasons.map(({ code }) => code)]));
const one = (view: VerificationView, id: string) => view.requirements.find((item) => item.id === id);

it('is ready only when every source holds, and keeps the engine outcome beside it', () => {
  const view = see();
  expect(open(view)).toEqual({});
  expect(view).toMatchObject({ develop: 'ready', engine: { outcome: 'PASS', current: true }, checklist: { result: 'clear', current: true } });
  expect(one(view, 'offline.changed-tests')).toMatchObject({ state: 'met', engineStatus: 'PASS', runs: [{ tests: { run: 5, skipped: 0 }, environment: { platform: 'win32' } }] });
});

it('uses the names and exceptions the merge policy itself lists', () => {
  const merge = readFileSync(path.join(overlay, 'merge.md'), 'utf8');
  const releasing = readFileSync(path.resolve(overlay, '../docs/RELEASING.md'), 'utf8');
  const ci = readFileSync(path.resolve(overlay, '../.github/workflows/ci.yml'), 'utf8');
  for (const name of DEVELOP_RULES.requiredCi) expect(merge).toContain(`\`${name}\``);
  for (const name of DEVELOP_RULES.ciWhenItRuns) expect(releasing).toContain(name);
  for (const name of [...DEVELOP_RULES.requiredCi, ...DEVELOP_RULES.ciWhenItRuns]) expect(ci).toContain(`name: ${name}\n`.replace('\n', ci.includes('\r\n') ? '\r\n' : '\n'));
  const live = policy.checks.filter(({ id }) => id.startsWith('live.')).map(({ id }) => id);
  for (const id of live) {
    const { advisory } = scenarioChecklist(id);
    expect(advisory.includes(id), id).toBe(DEVELOP_RULES.advisoryWhenNotRun.includes(id));
  }
  function scenarioChecklist(id: string): { advisory: string[] } {
    const { checklist } = scenario({ ids: ['static.lint', id] });
    return checklist.state === 'read' ? (checklist.value as { output: { advisory: string[] } }).output : { advisory: [] };
  }
});

describe('E13: exit zero, zero tests', () => {
  const none = { tests: 0, pass: 0, fail: 0, skipped: 0, cancelled: 0, todo: 0 };

  it('does not take an engine pass without a test, although the checklist is clear', () => {
    const view = see({ checks: { 'offline.changed-tests': { counts: none } } });
    expect(view.checklist.result).toBe('clear');
    expect(view.engine.outcome).toBe('PASS');
    expect(open(view)).toEqual({ 'offline.changed-tests': ['no-tests-run'] });
  });

  it('does not take a pass whose test count is missing, or a run in which everything was skipped', () => {
    expect(open(see({ checks: { 'offline.changed-tests': { counts: undefined } } }))).toEqual({ 'offline.changed-tests': ['tests-unknown'] });
    const skipped = see({ checks: { 'offline.changed-tests': { status: 'FAIL', reason: 'MISSING_OR_INCOMPLETE_TEST_SUMMARY', counts: { ...none, tests: 4, skipped: 4 } } } });
    expect(open(skipped)['offline.changed-tests']).toContain('check-failed');
    expect(skipped.develop).toBe('held');
  });

  it('does not take supplied evidence with no, unknown or skipped tests', () => {
    const e2e = (tests: Partial<CheckRun['tests']>) => open(see({
      ids: ['static.lint', 'e2e.git'], input: { runs: [verifier, run('e2e.git', { tests: { expected: 3, run: 3, skipped: 0, failed: 0, ...tests } })] }
    }))['e2e.git'];
    expect(e2e({})).toBeUndefined();
    expect(e2e({ run: 0 })).toContain('no-tests-run');
    expect(e2e({ run: null })).toContain('tests-unknown');
    expect(e2e({ skipped: 1 })).toContain('tests-skipped');
    expect(e2e({ failed: 1 })).toContain('check-failed');
  });
});

describe('E14: the change weakens policy or helper', () => {
  it('holds a change to the policy until the owner approves this commit', () => {
    const input = { changedPaths: ['.vstack/policy.json'] };
    const held = see({ input });
    expect(open(held)).toEqual({ 'hold:policy': ['approval-missing'] });
    const approve = (over: Partial<Decision> = {}) => decision({
      id: 'approval', kind: 'approval', subject: { repository, pullRequest: number, head, hold: 'hold:policy' }, who: { name: 'owner', kind: 'person', role: 'owner' }, ...over
    });
    const approved = (over?: Partial<Decision>) => see({ input: { ...input, decisions: [decision(), approve(over)] } });
    expect(open(approved())).toEqual({});
    expect(open(approved({ who: { name: 'bot', kind: 'agent', role: 'owner' } }))).toHaveProperty('hold:policy');
    expect(open(approved({ who: { name: 'someone', kind: 'person', role: 'other' } }))).toHaveProperty('hold:policy');
    expect(open(approved({ subject: { repository, pullRequest: number, head: old, hold: 'hold:policy' } }))).toHaveProperty('hold:policy');
    expect(open(approved({ outcome: 'refused' }))).toEqual({ 'hold:policy': ['approval-refused'] });
  });

  it('does not take records made with the proposed policy or helper', () => {
    const weaker = { ...pins, policySha256: '9'.repeat(64) };
    expect(open(see({ plan: { binding: weaker }, report: { binding: weaker } }))).toMatchObject({ plan: ['policy-not-from-base'], report: ['policy-not-from-base'] });
    expect(open(see({ plan: { policySource: { mode: 'candidate', path: '.vstack/policy.json' } } })).plan).toContain('policy-not-from-base');
    const helper = see({ checklist: { helperBlob: '9'.repeat(40) } });
    expect(helper.checklist).toMatchObject({ result: 'clear', current: false });
    expect(open(helper)).toEqual({ checklist: ['helper-not-from-base'] });
  });

  it('notices an easier check or a left-out check under the right policy digest', () => {
    const easier = { ...definition('static.lint'), argv: ['node', '-e', '0'] };
    expect(open(see({ plan: { checks: [easier, definition('offline.changed-tests')] } })).plan).toEqual(['policy-not-from-base']);
    expect(open(see({ plan: { rules: [{ id: 'rule', require: [] }, { id: 'code-and-tooling', require: [] }] } })).plan).toContain('plan-incomplete');
  });

  it('uses no easier policy when the one on the target branch is broken', () => {
    const view = see({ input: { trusted: { policy: { version: 2 }, policySha256: pins.policySha256, policyBlob, helperBlob } } });
    expect(open(view)).toMatchObject({ policy: ['policy-unreadable'], plan: ['policy-unreadable'] });
    expect(view.develop).toBe('held');
  });
});

describe('E18: allowed and not allowed skips', () => {
  const counts = { tests: 5, pass: 4, fail: 0, skipped: 1, cancelled: 0, todo: 0 };
  const mixed = { status: 'FAIL', reason: 'MISSING_OR_INCOMPLETE_TEST_SUMMARY', counts };
  const test = { file: 'tests/a.test.ts', name: 'works on POSIX', condition: 'process.platform !== win32' };
  const skips = (options: Scenario, over: Json = {}) => {
    const input = scenario(options);
    const comparison = {
      schemaVersion: 1, check: 'offline.changed-tests', repository, pullRequest: number, base, head, platform: 'win32',
      reportSha256: input.report.state === 'read' ? input.report.sha256 : '', skipped: [{ ...test, explanation: 'POSIX only' }],
      baseline: { platform: 'win32', skipped: [test] }, ...over
    };
    return evaluateVerification({ ...input, skips: [comparison] });
  };
  const options: Scenario = { checks: { 'offline.changed-tests': mixed } };

  it('accepts an explained skip the target branch has too, and leaves the engine at FAIL', () => {
    const view = skips(options);
    expect(open(view)).toEqual({});
    expect(view).toMatchObject({ develop: 'ready', engine: { outcome: 'FAIL' }, checklist: { result: 'evidence-needed' } });
    expect(one(view, 'offline.changed-tests')).toMatchObject({ state: 'met', engineStatus: 'FAIL', reasons: [{ code: 'tests-skipped', detail: '1' }], runs: [{ result: 'failed', tests: { run: 4, skipped: 1 } }] });
  });

  it.each([
    ['nobody compared them', undefined, 'skips-unreviewed'],
    ['the skip is new', { baseline: { platform: 'win32', skipped: [] } }, 'skip-new'],
    ['the condition changed', { baseline: { platform: 'win32', skipped: [{ ...test, condition: 'always' }] } }, 'skip-new'],
    ['it is not explained', { skipped: [test] }, 'skip-unexplained'],
    ['the list is empty', { skipped: [] }, 'skip-list-incomplete'],
    ['the base ran on another system', { baseline: { platform: 'linux', skipped: [test] } }, 'skip-other-platform'],
    ['it is about another report', { reportSha256: '0'.repeat(64) }, 'skips-unreviewed'],
    ['it is about another commit', { head: old }, 'skips-unreviewed']
  ])('stays open when %s', (_name, over, code) => {
    expect(open(over ? skips(options, over) : see(options))).toEqual({ 'offline.changed-tests': [code] });
  });

  it('stays open when the change edits the skipped test', () => {
    expect(open(skips({ ...options, input: { changedPaths: [test.file] } }))).toEqual({ 'offline.changed-tests': ['skip-affected'] });
  });

  it('tells a FAIL in which no test failed from every other one', () => {
    const only = (over: Json, id = 'offline.changed-tests') => one(see({ ids: [id], checks: { [id]: { ...mixed, ...over } } }), id)?.onlySkips;
    expect(only({})).toBe(true);
    expect(only({}, 'offline.processes')).toBe(true);
    for (const over of [{ exitCode: 1 }, { reason: 'EXIT' }, { signal: 'SIGTERM' }, { counts: { ...counts, pass: 3, fail: 1 } }, { counts: { ...counts, tests: 1, pass: 0 } }, { counts: { ...counts, tests: 6, cancelled: 1 } }, { counts: undefined }, { status: 'PASS' }]) {
      expect(only(over), JSON.stringify(over)).toBeUndefined();
    }
  });

  it('never takes a failure, or a skip in another suite, for an allowed skip', () => {
    expect(open(skips({ checks: { 'offline.changed-tests': { ...mixed, exitCode: 1, counts: { ...counts, pass: 3, fail: 1 } } } }))['offline.changed-tests']).toContain('check-failed');
    const other = skips({ ids: ['offline.processes'], checks: { 'offline.processes': mixed } }, { check: 'offline.processes' });
    expect(open(other)['offline.processes']).toContain('check-failed');
  });
});

describe('E19: an old or foreign waiver', () => {
  const comment = (body: string, over: Json = {}): Json => ({
    id: 'c1', url: `https://github.com/${repository}/pull/${number}#issuecomment-1`, author: { login: 'owner' }, authorAssociation: 'OWNER', body, createdAt: at,
    includesCreatedEdit: false, isMinimized: false, ...over
  });
  const waiver = (check = 'live.approval', commit = head): string =>
    `**Owner waiver for manual live checks:** PR head \`${commit}\`\n\n- \`${check}\`: blocked, not run. No provider credit was available.\n\n**Risk accepted:** the card is covered offline only.`;
  const waived = (comments: Json[], more: Scenario = {}) =>
    see({ ids: ['static.lint', 'live.approval'], ...more, input: { pullRequest: facts({ comments }), ...more.input } });

  it('counts for its pull request, full commit and named check, and is not a pass', () => {
    const view = waived([comment(waiver())]);
    expect(open(view)).toEqual({});
    expect(one(view, 'live.approval')).toMatchObject({ state: 'waived', engineStatus: 'NOT_RUN', reasons: [{ code: 'waived', detail: 'owner' }] });
    expect(view).toMatchObject({ engine: { outcome: 'BLOCKED' }, decisions: [{ counts: true }, { counts: true }] });
  });

  it('reads the "Waived check" form too', () => {
    const body = `Owner waiver for manual live checks:\n- PR head SHA: ${head}\n- Waived check: \`live.approval\`\n- Why not run: it needs a paid turn.\n- Risk accepted: \`live.electron\` was not looked at.`;
    expect(open(waived([comment(body)]))).toEqual({});
  });

  it.each([
    ['an older commit', comment(waiver('live.approval', old)), 'decision-other-commit'],
    ['a check of no plan', comment(waiver('live.packaged-update')), 'waiver-no-check'],
    ['a check that is not a live one', comment(waiver('static.lint')), 'waiver-not-allowed'],
    ['somebody else', comment(waiver(), { authorAssociation: 'COLLABORATOR' }), 'waiver-not-owner'],
    ['an edited comment', comment(waiver(), { includesCreatedEdit: true }), 'decision-ended'],
    ['a hidden comment', comment(waiver(), { isMinimized: true }), 'decision-ended'],
    ['no accepted risk', comment(waiver().replace(/\n\n\*\*Risk[\s\S]*/, '')), 'waiver-incomplete']
  ])('does not count from %s', (_name, item, code) => {
    const view = waived([item]);
    expect(open(view)['live.approval']).toEqual(['check-not-run']);
    expect(view.decisions[0]).toMatchObject({ counts: false });
    expect(view.decisions[0]?.reasons.map((reason) => reason.code)).toContain(code);
  });

  it('does not count when it is short, quoted, negated, about a failure or withdrawn', () => {
    const bodies = [
      waiver().replaceAll(head, head.slice(0, 8)), waiver().replace(/^/gm, '> '), `I do not waive this.\n${waiver()}`,
      waiver().replace('blocked, not run', 'run, 2 failed'), `${waiver()}\nEarlier head: ${old}`
    ];
    for (const body of bodies) expect(open(waived([comment(body)])), body).toHaveProperty(['live.approval']);
    expect(open(waived([comment(waiver()), comment('I withdraw the waiver.', { id: 'c2', createdAt: later })]))).toHaveProperty(['live.approval']);
  });

  it('does not count from another repository or pull request with the same check', () => {
    const own = (subject: Partial<Decision['subject']>) => decision({
      id: 'waiver', kind: 'waiver', subject: { repository, pullRequest: number, head, check: 'live.approval', ...subject },
      who: { name: 'owner', kind: 'person', role: 'owner' }, reason: 'No credit', risk: 'Accepted'
    });
    expect(open(waived([], { input: { decisions: [decision(), own({})], pullRequest: facts() } }))).toEqual({});
    for (const subject of [{ repository: 'other/app' }, { pullRequest: 8 }]) {
      expect(open(waived([], { input: { decisions: [decision(), own(subject)], pullRequest: facts() } }))).toHaveProperty(['live.approval']);
    }
  });

  describe('when the owner refused it', () => {
    const answer = (outcome: Decision['outcome'], when: string, over: Partial<Decision> = {}) => decision({
      id: `${outcome} ${when}`, kind: 'waiver', subject: { repository, pullRequest: number, head, check: 'live.approval' }, outcome, at: when,
      who: { name: 'owner', kind: 'person', role: 'owner' }, reason: 'Said why', risk: 'Weighed', ...over
    });
    const answered = (...answers: Decision[]) => waived([], { input: { decisions: [decision(), ...answers], pullRequest: facts() } });
    const counting = (view: VerificationView) => view.decisions.filter(({ decision: { kind }, counts }) => kind === 'waiver' && counts).map((entry) => entry.decision.id);

    const silent = { reason: null, risk: null };

    it('stays open for a refusal alone, with or without a reason', () => {
      for (const over of [{}, silent]) {
        const view = answered(answer('refused', at, over));
        expect(open(view)).toEqual({ 'live.approval': ['check-not-run', 'waiver-refused'] });
        expect(view.develop).toBe('held');
      }
    });

    it('stays open when a refusal follows a waiver, in whatever order they are listed', () => {
      const waiver = answer('given', at);
      const [no, silentNo] = [answer('refused', later), answer('refused', later, silent)];
      for (const view of [answered(waiver, no), answered(no, waiver), answered(waiver, silentNo)]) {
        expect(open(view)).toEqual({ 'live.approval': ['check-not-run', 'waiver-refused'] });
        expect(counting(view)).toEqual([`refused ${later}`]);
      }
    });

    it('counts again when a new waiver follows the refusal', () => {
      const answers = [answer('refused', at), answer('given', later)];
      for (const view of [answered(...answers), answered(...answers.reverse())]) {
        expect(open(view)).toEqual({});
        expect(one(view, 'live.approval')).toMatchObject({ state: 'waived', decisions: [`given ${later}`] });
        expect(counting(view)).toEqual([`given ${later}`]);
      }
    });

    it('ignores a refusal by somebody who cannot waive', () => {
      const stranger = answer('refused', later, { who: { name: 'someone', kind: 'person', role: 'other' } });
      expect(open(answered(answer('given', at), stranger))).toEqual({});
    });
  });

  it('never covers a check that failed', () => {
    const view = waived([comment(waiver())], { checks: { 'live.approval': { status: 'FAIL' } } });
    expect(open(view)['live.approval']).toContain('check-failed');
    const elsewhere = waived([comment(waiver())], { input: { pullRequest: facts({ comments: [comment(waiver())] }), runs: [verifier, run('live.approval', { result: 'failed' })] } });
    expect(open(elsewhere)['live.approval']).toEqual(['check-failed']);
  });
});

it('confirms no hosted check while the target branch can’t be read', () => {
  expect(open(see({ input: { targetTip: undefined } }))).toEqual({ 'target-tip': ['target-unknown'], [`ci:${gate}`]: ['ci-base-unknown'] });
});

describe('E20: local list clear, something else open', () => {
  it.each<[string, Partial<VerificationInput>, Record<string, string[]>]>([
    ['CI is running', { pullRequest: facts({ statusCheckRollup: [hosted({ status: 'IN_PROGRESS', conclusion: '' })] }) }, { [`ci:${gate}`]: ['ci-pending'] }],
    ['CI has not started', { pullRequest: facts({ statusCheckRollup: [] }) }, { [`ci:${gate}`]: ['ci-missing'] }],
    ['CI was skipped', { pullRequest: facts({ statusCheckRollup: [hosted({ conclusion: 'SKIPPED' })] }) }, { [`ci:${gate}`]: ['ci-not-successful'] }],
    ['another workflow uses the name', { pullRequest: facts({ statusCheckRollup: [hosted({ workflowName: 'Other' })] }) }, { [`ci:${gate}`]: ['ci-missing'] }],
    ['CI tested an older base', { pullRequest: facts({}, old) }, { [`ci:${gate}`]: ['ci-other-base'] }],
    ['nobody confirmed what CI tested', { pullRequest: parsePullRequest(github()) }, { [`ci:${gate}`]: ['ci-base-unknown'] }],
    ['the Windows job failed', { pullRequest: facts({ statusCheckRollup: [hosted(), hosted({ name: 'Windows Builder lifecycle (offline)', conclusion: 'FAILURE' })] }) },
      { 'ci:Windows Builder lifecycle (offline)': ['ci-not-successful'] }],
    ['nobody reviewed it', { decisions: [] }, { review: ['review-missing'] }],
    ['a review asked for changes', { decisions: [decision(), decision({ id: 'later', outcome: 'refused', at: later })] }, { review: ['review-refused'] }],
    ['nobody repeated the proof', { runs: [] }, { 'independent-verification': ['verification-missing', 'read-only-review'] }],
    ['the owner holds it', { holds: [{ id: 'wait', title: 'Wait for me' }] }, { wait: ['approval-missing'] }],
    ['the target moved', { targetTip: old, pullRequest: facts({}, old) }, { 'target-tip': ['target-moved'] }]
  ])('stays held when %s', (_name, input, expected) => {
    const view = see({ input });
    expect(view.checklist).toMatchObject({ result: 'clear', current: true });
    expect(view.engine.outcome).toBe('PASS');
    expect(open(view)).toEqual(expected);
    expect(view.develop).toBe('held');
  });

  it('takes the newest attempt of a hosted check and says that it was a retry', () => {
    const second = { startedAt: later, detailsUrl: 'https://github.com/example/app/actions/runs/2/job/2' };
    const retried = see({ input: { pullRequest: facts({ statusCheckRollup: [hosted(second), hosted({ conclusion: 'FAILURE' })] }) } });
    expect(one(retried, `ci:${gate}`)).toMatchObject({ state: 'met', reasons: [{ code: 'ci-retried' }] });
    const worse = see({ input: { pullRequest: facts({ statusCheckRollup: [hosted(), hosted({ ...second, conclusion: 'FAILURE' })] }) } });
    expect(open(worse)).toEqual({ [`ci:${gate}`]: ['ci-not-successful'] });
  });

  it('keeps a request for changes on GitHub standing after a push, and ignores approvals from strangers', () => {
    const review = (over: Json) => ({ id: 'r1', author: { login: 'person' }, authorAssociation: 'MEMBER', state: 'CHANGES_REQUESTED', submittedAt: at, commit: { oid: old }, ...over });
    expect(open(see({ input: { pullRequest: facts({ reviews: [review({})] }) } }))).toEqual({ review: ['review-refused', 'same-family'] });
    const stranger = review({ state: 'APPROVED', authorAssociation: 'NONE', commit: { oid: head } });
    expect(open(see({ input: { decisions: [], pullRequest: facts({ reviews: [stranger] }) } }))).toEqual({ review: ['review-missing'] });
    expect(open(see({ input: { decisions: [], pullRequest: facts({ reviews: [{ ...stranger, authorAssociation: 'OWNER' }] }) } }))).toEqual({});
  });

  it('leaves release and sync-back pull requests to their own process', () => {
    for (const over of [{ baseRefName: 'master' }, { headRefName: 'bot/sync-v1.2.3' }, { headRefName: 'release-please--branches--develop' }]) {
      const view = see({ input: { pullRequest: facts(over) } });
      expect(view.develop).toBe('not-applicable');
      expect(open(view).target).toEqual(['strict-target']);
    }
  });
});

describe('R10: same family where another is required', () => {
  it('counts on the ordinary develop path, and says what it is', () => {
    expect(one(see(), 'review')).toMatchObject({ state: 'met', decisions: ['review'], reasons: [{ code: 'same-family' }] });
  });

  it('stays open where a different family is required, for the same and for an unknown family', () => {
    const family = (value: 'same' | 'different' | 'unknown') => open(see({
      input: { requireDifferentFamily: true, decisions: [decision({ independence: { fresh: true, readOnly: true, family: value } })] }
    }));
    expect(family('same')).toEqual({ review: ['same-family', 'family-required'] });
    expect(family('unknown')).toEqual({ review: ['family-unknown', 'family-required'] });
    expect(family('different')).toEqual({});
    expect(open(see({ input: { pullRequest: facts({ baseRefName: 'master' }) } })).review).toEqual(['same-family', 'family-required']);
  });

  it('does not take an agent for a person, or a builder for a fresh reviewer', () => {
    expect(open(see({ plan: { reviews: [{ role: 'reviewer', agentAllowed: false }] } })).review).toContain('person-required');
    expect(open(see({ input: { decisions: [decision({ independence: { fresh: false, readOnly: true, family: 'different' } })] } }))).toEqual({ review: ['not-fresh'] });
  });

  it('wants a second person as approver', () => {
    const person = (name: string, over: Partial<Decision> = {}) => decision({ id: name, who: { name, kind: 'person', role: 'approver' }, independence: undefined, ...over });
    const approve = (name: string) => person(name, { id: `${name} approves`, kind: 'approval', subject: { repository, pullRequest: number, head, hold: 'approver' } });
    const plan = { reviews: [{ role: 'reviewer', agentAllowed: false }, { role: 'approver', agentAllowed: false }] };
    expect(open(see({ plan, input: { decisions: [person('one'), approve('one')] } }))).toEqual({ approver: ['same-person'] });
    expect(open(see({ plan, input: { decisions: [person('one'), approve('two')] } }))).toEqual({});
  });
});

describe('a later answer without a clear result', () => {
  const owner = { name: 'owner', kind: 'person', role: 'owner' } as const;
  const answers = (subject: Partial<Decision['subject']>, over: Partial<Decision>, ...outcomes: Decision['outcome'][]) => outcomes.map((outcome, hour) => decision({
    id: `${hour} ${outcome}`, subject: { repository, pullRequest: number, head, ...subject }, outcome, at: `2026-12-30T1${hour}:00:00Z`, independence: undefined, who: owner, reason: 'Said why', risk: 'Weighed', ...over
  }));
  const cases: [string, string, Scenario, (...outcomes: Decision['outcome'][]) => Decision[]][] = [
    ['an approval', 'hold:policy', { input: { changedPaths: ['.vstack/policy.json'] } }, (...outcomes) => answers({ hold: 'hold:policy' }, { kind: 'approval' }, ...outcomes)],
    ['a review of one check', 'review.prose', { ids: ['static.lint', 'review.prose'] }, (...outcomes) => answers({ check: 'review.prose' }, {}, ...outcomes)],
    ['a waiver', 'live.approval', { ids: ['static.lint', 'live.approval'] }, (...outcomes) => answers({ check: 'live.approval' }, { kind: 'waiver' }, ...outcomes)]
  ];

  it.each(cases)('ends %s, until the same person says yes again', (_name, id, options, say) => {
    const after = (...outcomes: Decision['outcome'][]) => {
      const view = see({ ...options, input: { ...options.input, decisions: [decision(), ...say(...outcomes)] } });
      return { open: id in open(view), counting: view.decisions.filter(({ decision: { subject }, counts }) => (subject.check ?? subject.hold) === id && counts).map((entry) => entry.decision.id) };
    };
    expect(after('given')).toEqual({ open: false, counting: ['0 given'] });
    expect(after('given', 'inconclusive')).toEqual({ open: true, counting: [] });
    expect(after('given', 'inconclusive', 'given')).toEqual({ open: false, counting: ['2 given'] });
    expect(after('inconclusive', 'given')).toEqual({ open: false, counting: ['1 given'] });
  });

  it('includes a yes that was taken back, and a yes nobody may give or asked for is not called one that counts', () => {
    const input = (...decisions: Decision[]) => see({ input: { changedPaths: ['.vstack/policy.json'], decisions: [decision(), ...decisions] } });
    const [yes, again] = answers({ hold: 'hold:policy' }, { kind: 'approval' }, 'given', 'given') as [Decision, Decision];
    const back = input(yes, { ...again, ended: { at: later, why: 'withdrawn' } });
    expect(open(back)).toEqual({ 'hold:policy': ['approval-missing'] });
    const [visitor] = answers({ hold: 'hold:policy' }, { kind: 'approval', who: { name: 'visitor', kind: 'person', role: 'other' } }, 'given');
    const [unasked] = answers({ hold: 'hold:other' }, { kind: 'approval' }, 'given');
    for (const view of [back, input(visitor!), input(unasked!)]) expect(view.decisions.filter(({ decision: { kind }, counts }) => kind === 'approval' && counts)).toEqual([]);
  });

  it('about another commit ends nothing here', () => {
    const [yes] = answers({ hold: 'hold:policy' }, { kind: 'approval' }, 'given');
    const elsewhere = answers({ hold: 'hold:policy', head: old }, { kind: 'approval' }, 'given', 'inconclusive')[1]!;
    expect(open(see({ input: { changedPaths: ['.vstack/policy.json'], decisions: [decision(), yes!, elsewhere] } }))).toEqual({});
  });
});

describe('records that are not about this change', () => {
  it.each<[string, Scenario, string, string]>([
    ['a missing plan', { input: { plan: { state: 'missing' } } }, 'plan', 'record-missing'],
    ['an unreadable report', { input: { report: { state: 'unreadable' } } }, 'report', 'record-unreadable'],
    ['a report in another format', { report: { schemaVersion: 1 } }, 'report', 'record-malformed'],
    ['an unfinished report', { report: { finishedAt: null } }, 'report', 'record-malformed'],
    ['a report without a system', { report: { runtime: { node: 'v22' } } }, 'report', 'record-malformed'],
    ['a report for another commit', { report: { binding: { ...pins, candidate: old } } }, 'report', 'record-stale'],
    ['a report for another base', { report: { binding: { ...pins, base: old } } }, 'report', 'record-stale'],
    ['a report for another task', { report: { binding: { ...pins, taskSha256: '0'.repeat(64) } } }, 'report', 'record-mismatch'],
    ['a report that lacks a check', { report: { checks: [engineCheck('static.lint')] } }, 'report', 'record-incomplete'],
    ['a checklist from another report', { checklist: { reportSha256: '0'.repeat(64) } }, 'checklist', 'record-mismatch'],
    ['a checklist whose exit code disagrees', { checklist: { exitCode: 2 } }, 'checklist', 'record-malformed'],
    ['no answer from GitHub', { input: { pullRequest: undefined } }, 'pull-request', 'record-unreadable'],
    ['another pull request', { input: { number: 8 } }, 'pull-request', 'record-foreign'],
    ['a broken recorded decision', { input: { decisions: [decision(), { kind: 'waiver' }] } }, 'records-decisions', 'record-malformed']
  ])('stays open for %s', (_name, options, id, code) => {
    const view = see(options);
    expect(open(view)[id]).toContain(code);
    expect(view.develop).toBe('held');
  });

  it('gives a stale plan one reason, not the policy differences that follow from it', () => {
    const stale = { binding: { ...pins, base: old, policySha256: '9'.repeat(64) } };
    expect(open(see({ plan: stale, report: stale }))).toMatchObject({ plan: ['record-stale'], report: ['record-stale'] });
  });

  it('shows the raw outcome of a stale report, marked as not current', () => {
    expect(see({ report: { binding: { ...pins, candidate: old } } }).engine).toMatchObject({ outcome: 'PASS', current: false });
  });

  it('takes a supplied result only for this plan and commit, from a known system and the right producer', () => {
    const e2e = (over: Partial<CheckRun>) => open(see({ ids: ['static.lint', 'e2e.git'], input: { runs: [verifier, run('e2e.git', over)] } }))['e2e.git'];
    expect(e2e({ binding: { ...binding, head: old } })).toContain('record-stale');
    expect(e2e({ binding: { ...binding, patchId: 'other' } })).toContain('record-mismatch');
    expect(e2e({ binding: { ...binding, repository: 'other/app' } })).toContain('record-foreign');
    expect(e2e({ environment: { platform: null, arch: null, node: null } })).toContain('environment-unknown');
    expect(e2e({ runner: { role: 'verifier', name: 'someone' } })).toContain('wrong-producer');
    expect(e2e({ result: 'unknown' }), 'whatever the counts say').toContain('check-unknown');
  });

  it('notices a checklist that leaves out a problem of the report', () => {
    const clear = { exitCode: 0, output: { baseRefName: 'develop', headRefName: 'feature', baseRefOid: base, headRefOid: head, blocked: [], evidence: [], advisory: [] } };
    expect(open(see({ ids: ['static.lint', 'e2e.git'], checklist: clear }))['e2e.git']).toContain('checklist-contradiction');
    const changed = see({ report: { outcome: 'BLOCKED', reasons: [{ code: 'CANDIDATE_CHANGED', detail: 'changed' }] }, checklist: clear });
    expect(open(changed)).toEqual({ 'engine:CANDIDATE_CHANGED': ['checklist-contradiction'] });
  });
});

it('keeps local user names out of what is shown', () => {
  const view = see({ report: { reasons: [{ code: 'LOG_WRITE_ERROR', detail: 'cannot write C:\\Users\\somebody\\log and /home/somebody/log' }] } });
  expect(JSON.stringify(view)).not.toContain('somebody');
});

it('explains a reason in plain words', () => {
  expect(verificationReasonText({ code: 'review-refused', detail: '$& Kim' })).toBe('$& Kim asked for changes.');
  expect(verificationReasonText({ code: 'no-tests-run' })).toBe('It ended without an error, but no test ran. That is not a pass.');
});
