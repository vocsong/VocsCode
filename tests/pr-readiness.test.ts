import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { runReadiness } from '../scripts/pr-readiness.mjs';

const script = path.resolve(import.meta.dirname, '../scripts/pr-readiness.mjs');
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const moved = 'c'.repeat(40);
const patchId = 'd'.repeat(40);
const ts = '2026-11-30T00:00:00Z';
const pr = { headRefOid: head, baseRefOid: base, baseRefName: 'develop', state: 'OPEN', isDraft: false };
const preflight = ['pr', 'view', '12', '--json', 'headRefOid,baseRefOid,baseRefName,state,isDraft'];
const reread = ['pr', 'view', '12', '--json', 'headRefOid'];
const mergeCall = (expected: string) => ['pr', 'merge', '12', '--squash', '--match-head-commit', expected];
const readback = ['pr', 'view', '12', '--json', 'state,mergedAt,mergeCommit,headRefOid,mergeStateStatus,autoMergeRequest'];

function entry(criterion: string, sha256 = '1'.repeat(64)) {
  return { criterion, required: true, check: `npm run ${criterion}`, inputs: [{ id: 'file:config', sha256 }] };
}
function result(criterion: string, status = 'PASS') {
  return { ...entry(criterion), status, evidenceRefs: ['test.log'] };
}
function planned(id: string) {
  return { id, required: true, kind: 'command', command: `npm run ${id}`, reasons: [], status: 'selected' };
}
function fixture() {
  return {
    plan: { version: 1, base, candidate: head, trusted: true, policySource: 'base', policyChanged: false,
      plannerChanged: false, empty: false, changed: ['feature.txt'], missingPrerequisites: [],
      checks: [planned('lint')], proposed: [planned('proposed')], offlineSuites: null, uncovered: [] },
    record: { version: 1, task: 'demo', head, patchId, decisions: [], holds: [], next: [], entries: [result('lint')] },
    current: { version: 1, task: 'demo', entries: [entry('lint')] },
    review: { head, patchId, reviewers: ['reviewer'], blocking: [] as string[], ts },
  };
}

type Fixture = Omit<ReturnType<typeof fixture>, 'record'> & {
  record: Omit<ReturnType<typeof fixture>['record'], 'head' | 'patchId'> & { head?: string; patchId?: string };
  verdict?: { head: string; patchId: string; verdict: string };
};
type Reply = [string[], unknown, number?];
function run(data: Partial<Fixture>, replies: Reply[] = [[preflight, pr]], mode = ['check'],
  setup?: (cwd: string) => string[], linkedTemp = false) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs readiness-'));
  try {
    const extra = setup?.(cwd) ?? ['--plan', 'plan.json'];
    const env = { ...process.env };
    if (linkedTemp) {
      const target = path.join(cwd, 'temp');
      const alias = path.join(cwd, 'temp-alias');
      mkdirSync(target);
      symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
      env.TMPDIR = env.TMP = env.TEMP = alias;
    }
    for (const [name, value] of Object.entries(data)) {
      if (value !== undefined) writeFileSync(path.join(cwd, `${name}.json`), JSON.stringify(value));
    }
    const fake = path.resolve(import.meta.dirname, 'fixtures/playbook-acceptance/fake-gh.cjs');
    const calls = path.join(cwd, 'calls.jsonl');
    const queue = path.join(cwd, 'replies.json');
    writeFileSync(calls, '');
    writeFileSync(queue, JSON.stringify(replies));
    const proc = spawnSync(process.execPath, [script, ...mode, '--pr', '12', ...extra,
      '--record', 'record.json', '--current', 'current.json', ...(data.review ? ['--review', 'review.json'] : []),
      ...(data.verdict ? ['--verdict', 'verdict.json'] : [])], {
      cwd, env: { ...env, VOCS_READINESS_GH: fake, TEST_GH_CALLS: calls, TEST_GH_REPLIES: queue,
        TEST_GH_HANDLER: '' }, encoding: 'utf8', timeout: 15_000,
    });
    return { status: proc.status, stderr: proc.stderr, discoveryRan: existsSync(path.join(cwd, 'discovery-ran')),
      json: proc.stdout ? JSON.parse(proc.stdout) : null,
      calls: readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it('reports READY, carries matched proof, and does not require proposed checks or write to the PR', () => {
  const actual = run(fixture());
  expect(actual.status, actual.stderr).toBe(0);
  expect(actual.json).toMatchObject({ status: 'READY', reasons: [], head, base,
    reuse: [{ id: 'lint', action: 'carry-forward' }], proposed: [{ id: 'proposed' }],
    note: expect.stringMatching(/human approvals.*GitHub checks/i) });
  expect(actual.calls).toEqual([preflight]);
});

it.each([
  ['review-stale', (f: Fixture) => ({ ...f, review: { ...f.review, head: moved } })],
  ['review-stale', (f: Fixture) => ({ ...f, review: { ...f.review, blocking: ['open finding'] } })],
  ['review-missing', (f: Fixture) => ({ ...f, review: undefined })],
  ['check-failed', (f: Fixture) => ({ ...f, record: { ...f.record, entries: [result('lint', 'FAIL')] } })],
  ['check-blocked', (f: Fixture) => ({ ...f, record: { ...f.record, entries: [result('lint', 'BLOCKED')] } })],
  ['check-blocked', (f: Fixture) => ({ ...f, plan: { ...f.plan, checks: [{ ...planned('lint'), status: 'blocked', blockedBy: ['runtime'] }] } })],
  ['check-not-run', (f: Fixture) => ({ ...f, record: { ...f.record, entries: [result('lint', 'NOT RUN')] } })],
  ['check-not-collected', (f: Fixture) => ({ ...f, record: { ...f.record, entries: [] } })],
  ['plan-untrusted', (f: Fixture) => ({ ...f, plan: { ...f.plan, trusted: false } })],
  ['plan-untrusted', (f: Fixture) => ({ ...f, plan: { ...f.plan, policySource: 'candidate-bootstrap' } })],
  ['plan-empty', (f: Fixture) => ({ ...f, plan: { ...f.plan, empty: true, checks: [] } })],
  ['plan-stale', (f: Fixture) => ({ ...f, plan: { ...f.plan, candidate: moved } })],
  ['plan-stale', (f: Fixture) => ({ ...f, plan: { ...f.plan, base: moved } })],
  ['stale-inputs', (f: Fixture) => ({ ...f, current: { ...f.current, entries: [entry('lint', '2'.repeat(64))] } })],
  ['stale-inputs', (f: Fixture) => ({ ...f, current: { ...f.current, entries: [entry('other')] } })],
  ['verdict-stale', (f: Fixture) => ({ ...f, verdict: { head, patchId, verdict: 'NOT VERIFIED' } })],
] as const)('reports %s', (code, change) => {
  const actual = run(change(fixture()));
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json).toMatchObject({ status: 'NOT READY', reasons: [{ code, detail: expect.any(String) }] });
  expect(actual.calls).toEqual([preflight]);
});

it.each([
  ['pr-not-open', { ...pr, state: 'CLOSED' }],
  ['pr-draft', { ...pr, isDraft: true }],
] as const)('reports %s from observed PR metadata', (code, remote) => {
  const actual = run(fixture(), [[preflight, remote]]);
  expect(actual.status).toBe(1);
  expect(actual.json).toMatchObject({ status: 'NOT READY', reasons: [{ code }] });
  expect(actual.calls).toEqual([preflight]);
});

it('warns about unbound proof in report-only check', () => {
  const f: Fixture = fixture();
  delete f.record.head;
  delete f.record.patchId;
  const actual = run(f);
  expect(actual.status).toBe(0);
  expect(actual.json).toMatchObject({ status: 'READY', reasons: [], warnings: [{ code: 'proof-unbound' }] });
  expect(actual.calls).toEqual([preflight]);
});

it('rejects a moved remote head but permits reusing still-matching individual proof', () => {
  const f = fixture();
  f.plan.checks.push(planned('test'));
  f.current.entries.push(entry('test', '2'.repeat(64)));
  f.record.entries.push(result('test'));
  const actual = run(f, [[preflight, { ...pr, headRefOid: moved }]]);
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json.reasons.map(({ code }: { code: string }) => code)).toEqual(['head-moved', 'plan-stale', 'review-stale', 'stale-inputs']);
  expect(actual.json.reuse).toEqual([{ id: 'lint', action: 'carry-forward' },
    { id: 'test', action: 'rerun', reason: expect.stringContaining('file:config') }]);
});

it('resumes with mixed current, stale and missing results', () => {
  const f = fixture();
  f.plan.checks.unshift(planned('test'), planned('build'));
  f.current.entries.push(entry('test', '2'.repeat(64)), entry('build'));
  f.record.entries.push(result('test'));
  const actual = run(f);
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json.reuse).toEqual([{ id: 'build', action: 'rerun', reason: expect.stringMatching(/record/) },
    { id: 'lint', action: 'carry-forward' }, { id: 'test', action: 'rerun', reason: expect.stringContaining('file:config') }]);
});

it('does not accept a verdict tied to another head', () => {
  const actual = run({ ...fixture(), verdict: { head: moved, patchId, verdict: 'VERIFIED' } });
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json.reasons).toEqual([{ code: 'head-moved', detail: expect.stringContaining('Verdict head') }]);
});

it('returns a JSON input error for a malformed portable record or invalid CLI usage', () => {
  const f = fixture();
  f.record.entries = [result('lint', 'SKIPPED')];
  expect(run(f)).toMatchObject({ status: 2, json: { status: 'ERROR', error: expect.stringContaining('record.entries') } });
  expect(runReadiness(['merge', '--pr', '12', '--record', 'record.json', '--current', 'current.json']))
    .toMatchObject({ exitCode: 2, report: { status: 'ERROR', error: expect.stringContaining('Usage') } });
});

function testGit(cwd: string) {
  return (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.git/no-hooks', ...args], { cwd, encoding: 'utf8' }).trim();
}

function runMerge(prepare: (f: Fixture, remote: typeof pr) => Reply[], options: { expect?: string; flags?: string[] } = {}) {
  const f: Fixture = fixture();
  const replies: Reply[] = [];
  const mode = ['merge'];
  return run(f, replies, mode, (cwd) => {
    const git = testGit(cwd);
    git('init', '-b', 'develop');
    mkdirSync(path.join(cwd, 'scripts'));
    writeFileSync(path.join(cwd, 'scripts/check-plan.mjs'), readFileSync(path.resolve(import.meta.dirname, '../scripts/check-plan.mjs')));
    writeFileSync(path.join(cwd, 'scripts/check-policy.json'), JSON.stringify({ rules: [], fallback: {
      id: 'fallback', paths: [], checks: [planned('lint')],
    } }));
    git('add', '.');
    git('commit', '-m', 'Base');
    const baseRefOid = git('rev-parse', 'HEAD');
    writeFileSync(path.join(cwd, 'feature.txt'), 'candidate');
    git('add', '.');
    git('commit', '-m', 'Candidate');
    const headRefOid = git('rev-parse', 'HEAD');
    f.record.head = f.review.head = f.plan.candidate = headRefOid;
    f.plan.base = baseRefOid;
    mode.push('--expect-head', options.expect ?? headRefOid);
    replies.push(...prepare(f, { ...pr, headRefOid, baseRefOid }));
    return options.flags ?? [];
  });
}

it.each([
  ['proof has no head', ['proof-unbound'], (f: Fixture) => { delete f.record.head; }],
  ['record has no patch ID despite a VERIFIED verdict', ['proof-unbound'], (f: Fixture, remote: typeof pr) => {
    delete f.record.patchId;
    f.verdict = { head: remote.headRefOid, patchId, verdict: 'VERIFIED' };
  }],
  ['verdict head differs', ['head-moved', 'proof-unbound'], (f: Fixture) => {
    delete f.record.head;
    f.verdict = { head: moved, patchId, verdict: 'VERIFIED' };
  }],
  ['verdict is not VERIFIED', ['proof-unbound', 'verdict-stale'], (f: Fixture, remote: typeof pr) => {
    delete f.record.head;
    f.verdict = { head: remote.headRefOid, patchId, verdict: 'INCONCLUSIVE' };
  }],
  ['review patch ID differs', ['review-stale'], (f: Fixture) => { f.review.patchId = moved; }],
] as const)('refuses merge when %s', (_name, codes, change) => {
  const actual = runMerge((f, remote) => {
    change(f, remote);
    return [[preflight, remote], [reread, { headRefOid: remote.headRefOid }], [mergeCall(remote.headRefOid), null],
      [readback, { state: 'MERGED', headRefOid: remote.headRefOid, mergedAt: ts, mergeCommit: { oid: moved } }]];
  });
  expect(actual.json).toMatchObject({ status: 'NOT READY', reasons: codes.map((code) => ({ code })), merge: { status: 'refused' } });
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.calls).toEqual([preflight]);
});

it('rejects --plan in merge mode before calling GitHub', () => {
  const actual = run(fixture(), [[preflight, pr]], ['merge', '--expect-head', head]);
  expect(actual.json).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/merge.*--plan/) });
  expect(actual.status).toBe(2);
  expect(actual.calls).toEqual([]);
});

it('refuses merge if not ready without a second GitHub call', () => {
  const actual = runMerge((f, remote) => {
    f.review.blocking = ['open finding'];
    return [[preflight, remote]];
  });
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json.merge.status).toBe('refused');
  expect(actual.calls).toEqual([preflight]);
});

it.each([undefined, moved])('refuses merge if the head moves after check (expect-head override %s)', (expected) => {
  const actual = runMerge((_f, remote) => [[preflight, remote], [reread, { headRefOid: moved }]], { expect: expected });
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json.merge).toMatchObject({ status: 'refused', reason: { code: 'head-moved' } });
  expect(actual.calls).toEqual([preflight, reread]);
});

it.each([
  { name: 'open without queue evidence', state: 'OPEN', want: 'failed' },
  { name: 'open with auto-merge enabled', state: 'OPEN', autoMergeRequest: { enabledAt: ts }, want: 'queued' },
  { name: 'open in the merge queue', state: 'OPEN', mergeStateStatus: 'QUEUED', ghExit: 1, want: 'queued' },
  { name: 'merged expected head', state: 'MERGED', want: 'merged' },
  { name: 'merged different head', state: 'MERGED', readbackHead: moved, want: 'failed' },
  { name: 'merged despite gh failure', state: 'MERGED', ghExit: 1, want: 'merged' },
  { name: 'closed without merging', state: 'CLOSED', want: 'failed' },
  { name: 'unreadable readback', state: 'MERGED', readbackExit: 1, want: 'failed' },
])('reports $want when readback is $name', ({ state, readbackHead, ghExit, readbackExit, autoMergeRequest, mergeStateStatus, want }) => {
  const mergedAt = state === 'MERGED' ? ts : null;
  const mergeCommit = state === 'MERGED' ? { oid: moved } : null;
  let call: string[] = [];
  const actual = runMerge((_f, remote) => {
    call = mergeCall(remote.headRefOid);
    return [[preflight, remote], [reread, { headRefOid: remote.headRefOid }], [call, null, ghExit],
      [readback, { state, mergedAt, mergeCommit, headRefOid: readbackHead ?? remote.headRefOid,
        autoMergeRequest: autoMergeRequest ?? null, mergeStateStatus: mergeStateStatus ?? 'CLEAN' }, readbackExit]];
  });
  expect(actual.json.merge).toMatchObject(readbackExit ? { status: want } : { status: want, state, mergedAt, mergeCommit });
  expect(actual.status, actual.stderr).toBe(want === 'merged' ? 0 : 1);
  if (want === 'merged' && ghExit) expect(actual.json.merge.warning).toMatch(/gh pr merge failed/);
  expect(actual.calls).toEqual([preflight, reread, call, readback]);
});

it('accepts a head-matched VERIFIED verdict as the head binding and passes --subject to gh', () => {
  const subject = 'fix: Keep the checked head';
  let call: string[] = [];
  const actual = runMerge((f, remote) => {
    delete f.record.head;
    const { headRefOid } = remote;
    f.verdict = { head: headRefOid, patchId, verdict: 'VERIFIED' };
    call = [...mergeCall(headRefOid), `--subject=${subject}`];
    return [[preflight, remote], [reread, { headRefOid }], [call, null],
      [readback, { state: 'MERGED', headRefOid, mergedAt: ts, mergeCommit: { oid: moved } }]];
  }, { flags: ['--plan-from-base', '--subject', subject] });
  expect(actual.status).toBe(0);
  expect(actual.json).toMatchObject({ status: 'READY', warnings: [], merge: { status: 'merged' } });
  expect(actual.calls).toEqual([preflight, reread, call, readback]);
});

it('returns an input error when the first PR read fails without calling merge', () => {
  const actual = runMerge(() => [[preflight, null, 1]]);
  expect(actual).toMatchObject({ status: 2, json: { status: 'ERROR', error: expect.stringContaining('gh pr view') } });
  expect(actual.calls).toEqual([preflight]);
});

it.each([[null, 1], [{ headRefOid: 'invalid' }, 0]] as const)('refuses merge when the PR re-read fails (%j, exit %i)', (reply, exit) => {
  const actual = runMerge((_f, remote) => [[preflight, remote], [reread, reply, exit]]);
  expect(actual.json).toMatchObject({ status: 'READY', merge: { status: 'refused', reason: { code: 'head-reread-failed' } } });
  expect(actual.status).toBe(1);
  expect(actual.calls).toEqual([preflight, reread]);
});

it.each([
  { flags: [], plannerChanged: true },
  { flags: ['--plan-from-base'], plannerChanged: true },
  { flags: [], plannerChanged: false },
  { flags: ['--plan-from-base'], plannerChanged: false, linkedTemp: true },
])('plans from the base without running candidate discovery (%j)', ({ flags, plannerChanged, linkedTemp }) => {
  const f = fixture();
  const replies: Reply[] = [];
  const actual = run(f, replies, ['check'], (cwd) => {
    const git = testGit(cwd);
    git('init', '-b', 'develop');
    const source = path.resolve(import.meta.dirname, '../scripts');
    mkdirSync(path.join(cwd, 'scripts'));
    const planner = path.join(cwd, 'scripts/check-plan.mjs');
    writeFileSync(planner, readFileSync(path.join(source, 'check-plan.mjs')));
    const id = plannerChanged ? 'lint' : 'offline.changed-tests';
    f.current.entries = [entry(id)];
    f.record.entries = [result(id)];
    writeFileSync(path.join(cwd, 'scripts/check-policy.json'), JSON.stringify({ rules: [], fallback: {
      id: 'fallback', paths: [], checks: [planned(id)],
    } }));
    const marker = path.join(cwd, 'discovery-ran');
    writeFileSync(path.join(cwd, 'scripts/test-changed.mjs'), `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(marker)}, 'unexpected discovery');`);
    git('add', '.');
    git('commit', '-m', 'Base');
    const baseRefOid = git('rev-parse', 'HEAD');
    if (plannerChanged) writeFileSync(planner, 'throw new Error("candidate planner ran");');
    writeFileSync(path.join(cwd, 'feature.txt'), 'candidate');
    git('add', '.');
    git('commit', '-m', 'Candidate');
    const headRefOid = git('rev-parse', 'HEAD');
    f.record.head = f.review.head = headRefOid;
    replies.push([preflight, { ...pr, baseRefOid, headRefOid }]);
    return flags;
  }, linkedTemp);
  expect(actual.status, JSON.stringify(actual.json)).toBe(plannerChanged ? 1 : 0);
  expect(actual.discoveryRan).toBe(false);
  expect(actual.json).toMatchObject({ reasons: plannerChanged ? [{ code: 'planner-changed' }] : [],
    reuse: [{ id: plannerChanged ? 'lint' : 'offline.changed-tests', action: 'carry-forward' }] });
});
