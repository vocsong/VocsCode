import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const mergeCall = ['pr', 'merge', '12', '--squash', '--match-head-commit', head];
const readback = ['pr', 'view', '12', '--json', 'state,mergedAt,mergeCommit'];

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

type Fixture = ReturnType<typeof fixture> & { verdict?: { head: string; patchId: string; verdict: string } };
type Reply = [string[], unknown, number?];
function run(data: Partial<Fixture>, replies: Reply[] = [[preflight, pr]], mode = ['check'],
  setup?: (cwd: string) => string[]) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs readiness-'));
  try {
    const extra = setup?.(cwd) ?? ['--plan', 'plan.json'];
    for (const [name, value] of Object.entries(data)) {
      if (value !== undefined) writeFileSync(path.join(cwd, `${name}.json`), JSON.stringify(value));
    }
    const fake = path.join(cwd, 'fake-gh.cjs');
    const calls = path.join(cwd, 'calls.jsonl');
    writeFileSync(calls, '');
    writeFileSync(fake, `const fs = require('node:fs');
      const args = process.argv.slice(2);
      const index = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').trim().split('\\n').filter(Boolean).length;
      fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
      const reply = ${JSON.stringify(replies)}[index];
      if (!reply || JSON.stringify(reply[0]) !== JSON.stringify(args)) process.exit(90);
      if (reply[1] !== null) console.log(JSON.stringify(reply[1]));
      process.exitCode = reply[2] ?? 0;`);
    const proc = spawnSync(process.execPath, [script, ...mode, '--pr', '12', ...extra,
      '--record', 'record.json', '--current', 'current.json', ...(data.review ? ['--review', 'review.json'] : []),
      ...(data.verdict ? ['--verdict', 'verdict.json'] : [])], {
      cwd, env: { ...process.env, VOCS_READINESS_GH: fake }, encoding: 'utf8', timeout: 15_000,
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
] as const)('reports %s', (code, change) => {
  const actual = run(change(fixture()));
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json).toMatchObject({ status: 'NOT READY', reasons: [{ code, detail: expect.any(String) }] });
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

const merge = ['merge', '--expect-head', head];
it('refuses merge if not ready without a second GitHub call', () => {
  const actual = run({ ...fixture(), review: undefined }, [[preflight, pr]], merge);
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json.merge.status).toBe('refused');
  expect(actual.calls).toEqual([preflight]);
});

it.each([head, moved])('refuses merge if the head moves after check (expected %s)', (expected) => {
  const actual = run(fixture(), [[preflight, pr], [reread, { headRefOid: moved }]], ['merge', '--expect-head', expected]);
  expect(actual.status, actual.stderr).toBe(1);
  expect(actual.json.merge).toMatchObject({ status: 'refused', reason: { code: 'head-moved' } });
  expect(actual.calls).toEqual([preflight, reread]);
});

it.each([
  ['OPEN', null, null, 0, 'queued', 1],
  ['MERGED', ts, { oid: moved }, 0, 'merged', 0],
  ['OPEN', null, null, 1, 'failed', 1],
] as const)('reports merge readback %s with gh exit %i (%s, %i)', (state, mergedAt, mergeCommit, ghExit, status, exit) => {
  const actual = run(fixture(), [[preflight, pr], [reread, { headRefOid: head }], [mergeCall, null, ghExit],
    [readback, { state, mergedAt, mergeCommit }]], merge);
  expect(actual.status, actual.stderr).toBe(exit);
  expect(actual.json.merge).toMatchObject({ status, state, mergedAt, mergeCommit });
  expect(actual.calls).toEqual([preflight, reread, mergeCall, readback]);
});

it.each([
  { flags: [], plannerChanged: true },
  { flags: ['--plan-from-base'], plannerChanged: true },
  { flags: [], plannerChanged: false },
])('plans from the base without running candidate discovery (%j)', ({ flags, plannerChanged }) => {
  const f = fixture();
  const replies: Reply[] = [];
  const actual = run(f, replies, ['check'], (cwd) => {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.git/no-hooks', ...args], { cwd, encoding: 'utf8' }).trim();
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
  });
  expect(actual.status, actual.stderr).toBe(plannerChanged ? 1 : 0);
  expect(actual.discoveryRan).toBe(false);
  expect(actual.json).toMatchObject({ reasons: plannerChanged ? [{ code: 'planner-changed' }] : [],
    reuse: [{ id: plannerChanged ? 'lint' : 'offline.changed-tests', action: 'carry-forward' }] });
});
