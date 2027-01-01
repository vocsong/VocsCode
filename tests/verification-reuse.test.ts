/**
 * When an earlier check result may be shown as reused (Q08): each thing that decides a result has to be the same and
 * known. The second half reads real Git trees and saved records through `jobVerification`. All numbers are made up.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { git, type gh } from '../src/main/git/exec';
import { jobVerification } from '../src/main/verification/job';
import { canonicalJson, policySchema, sha256, type CheckDefinition, type EngineCheck } from '../src/main/verification/records';
import { CLEAN_RUN_MS, reuseCheck, type EarlierRun, type Surroundings } from '../src/main/verification/reuse';
import { openRequirements, type JobVerification } from '../src/shared/verification';

const HOUR = 60 * 60_000;
const now = Date.parse('2026-12-30T10:00:00Z');
const unit: CheckDefinition = { id: 'offline.tests', kinds: ['unit'], source: 'run', report: 'junit', command: ['node', 'test.mjs'] };
const around: Surroundings = { tree: 't', base: 'b', policySha256: 'p', taskSha256: 'k', engine: '0.3.0', node: 'v22.1.0', git: 'git version 2.50.0', platform: 'win32', arch: 'x64' };
const pass = { tests: 5, pass: 5, fail: 0, skipped: 0, cancelled: 0, todo: 0 };
const earlier = (result: Partial<EngineCheck> = {}, over: Partial<EarlierRun> = {}, check = unit): EarlierRun => ({
  head: 'c'.repeat(40), finishedAt: new Date(now - HOUR).toISOString(), around,
  result: { id: check.id, source: 'run', status: 'PASS', exitCode: 0, signal: null, definitionSha256: sha256(canonicalJson(check)), inputsSha256: '1'.repeat(64), counts: pass, ...result } as EngineCheck, ...over
});
const ask = (runs: EarlierRun[], { check = unit, here = around, at = now } = {}) => reuseCheck(check, here, runs, at);

describe('one check', () => {
  it('is reused when all that decides it is the same, and says from which commit and when', () => {
    expect(ask([earlier()])).toEqual({ check: unit.id, use: 'reused', why: expect.any(String), from: { head: 'c'.repeat(40), at: now - HOUR } });
  });

  it.each(Object.keys(around) as (keyof Surroundings)[])('runs again when `%s` is another one, or isn’t known on either side', (part) => {
    const { use, why, from } = ask([earlier()], { here: { ...around, [part]: 'other' } });
    expect([use, from]).toEqual(['again', undefined]);
    expect(why).toMatch(/\.$/);
    for (const unknown of [ask([earlier()], { here: { ...around, [part]: undefined } }), ask([earlier({}, { around: { ...around, [part]: undefined } })]), ask([earlier({}, { around: { ...around, [part]: undefined } })], { here: { ...around, [part]: undefined } })]) {
      expect(unknown.use).toBe('again');
      expect(unknown.why).not.toBe(why);
    }
  });

  it.each<[string, Partial<EngineCheck>]>([
    ['another definition', { definitionSha256: '2'.repeat(64) }], ['no definition on record', { definitionSha256: undefined }], ['no inputs on record', { inputsSha256: undefined }],
    ['a failure', { status: 'FAIL', exitCode: 1 }], ['another exit code', { exitCode: 3 }], ['no exit code', { exitCode: undefined }], ['a signal', { signal: 'SIGTERM' }],
    ['a skipped test', { counts: { ...pass, pass: 4, skipped: 1 } }], ['no tests', { counts: { ...pass, tests: 0, pass: 0 } }], ['tests nobody counted', { counts: undefined }],
    ['a result the engine took over itself', { source: 'carried' }], ['one that did not run', { status: 'NOT_RUN' }], ['a waiver', { status: 'WAIVED', source: 'waiver' }]
  ])('runs again after %s', (_what, result) => { expect(ask([earlier(result)]).use).toBe('again'); });

  it('runs again when the definition on the target changed, even if only in a field the app doesn’t know', () => {
    expect(ask([earlier()], { check: { ...unit, timeoutMs: 5 } as CheckDefinition })).toMatchObject({ use: 'again', why: 'The check itself has changed since.' });
  });

  it('runs again once a clean run disagrees with an earlier pass, whichever came last', () => {
    const [before, after] = [3, 1].map((hours) => new Date(now - hours * HOUR).toISOString());
    for (const [good, bad] of [[before!, after!], [after!, before!]] as const) {
      expect(ask([earlier({}, { finishedAt: good }), earlier({ status: 'FAIL', exitCode: 1 }, { finishedAt: bad })])).toMatchObject({ use: 'again', why: 'It did not pass every time on exactly this.' });
    }
  });

  it('runs again after a day, and when the time makes no sense', () => {
    const then = (ms: number) => ask([earlier({}, { finishedAt: new Date(ms).toISOString() })]).use;
    expect([then(now - CLEAN_RUN_MS), then(now - CLEAN_RUN_MS - 1), then(now + 1)]).toEqual(['reused', 'again', 'again']);
    expect(ask([earlier({}, { finishedAt: 'yesterday' })]).use).toBe('again');
  });

  it.each<[string, Partial<CheckDefinition>]>([
    ['a person or model answers', { source: 'attested' }], ['proves a release', { kinds: ['unit', 'release'] }], ['needs tools nobody records', { needs: ['rust'] }], ['needs something in a form of a later version', { needs: 'rust' }]
  ])('never reuses one that %s', (_what, over) => {
    const check = { ...unit, ...over } as CheckDefinition;
    expect(ask([earlier({}, {}, check)], { check }).use).toBe('again');
  });
});

describe('a commit in a real repository', () => {
  const checks: CheckDefinition[] = [unit, { id: 'static.lint', kinds: ['lint'], source: 'run', report: 'exit' }, { id: 'live.approval', kinds: ['release'], source: 'attested', attestedBy: ['runner'] }, { id: 'offline.rust', kinds: ['unit'], source: 'run', report: 'exit' }];
  const rule = { id: 'default', require: ['offline.tests', 'static.lint', 'live.approval'] };
  const policyText = JSON.stringify({ version: 2, checks, rules: [], fallback: rule });
  policySchema.parse(JSON.parse(policyText));
  const url = 'https://github.com/example/app/pull/7';
  const runtime = { node: '', platform: process.platform, arch: process.arch, git: '' };
  let root: string;
  let repo: string;
  let evidence: string;
  let base: string;
  let first: string;
  const run = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const save = (name: string, text: string): void => { mkdirSync(path.dirname(path.join(repo, name)), { recursive: true }); writeFileSync(path.join(repo, name), text); };
  const commit = (text: string): string => { run('add', '-A'); run('commit', '-q', '--allow-empty', '-m', text); return run('rev-parse', 'HEAD'); };

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'vocs-reuse-'));
    repo = path.join(root, 'repo');
    evidence = path.join(repo, '.vstack-state', 'evidence');
    mkdirSync(repo);
    run('init', '-q', '-b', 'develop');
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']] as const) run('config', key, value);
    save('.gitignore', '.vstack-state/\n');
    save('.vstack/policy.json', policyText);
    save('.vstack/develop.mjs', 'throw new Error("must not run");\n');
    for (const name of ['package-lock.json', 'src/shared.ts', 'tests/fixtures/one.txt', 'tsconfig.json']) save(name, '1\n');
    base = commit('Base');
    run('switch', '-qc', 'feature');
    save('src/a.ts', 'export {};\n');
    first = commit('Change');
    runtime.node = execFileSync('node', ['--version'], { encoding: 'utf8' }).trim();
    runtime.git = run('--version');
  });
  beforeEach(() => { run('reset', '-q', '--hard', first); rmSync(evidence, { recursive: true, force: true }); mkdirSync(evidence, { recursive: true }); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const ran = new Date(Date.now() - HOUR).toISOString();
  const pins = (candidate: string, over: object = {}) => ({
    schemaVersion: 2, vstack: '0.3.0', profile: 'project', level: 'V1', policySource: { mode: 'base', path: '.vstack/policy.json' },
    binding: { base, candidate, patchId: 'patch', policySha256: sha256(policyText), taskSha256: 'f'.repeat(64), ...over }
  });
  const planned = checks.filter(({ id }) => rule.require.includes(id));
  const result = (check: CheckDefinition, over: object = {}) => ({
    id: check.id, kinds: check.kinds, source: check.source, definitionSha256: sha256(canonicalJson(check)), inputsSha256: '1'.repeat(64),
    ...(check.source === 'attested' ? { status: 'NOT_RUN' } : { status: 'PASS', exitCode: 0, signal: null, durationMs: 5, ...(check.report === 'junit' ? { counts: pass } : {}) }), ...over
  });
  const writePlan = (head: string) => writeFileSync(path.join(evidence, `${head}.plan.json`), JSON.stringify({ ...pins(head), checks: planned, rules: [rule], approvals: [], reviews: [], violations: [], errors: [], reasons: [] }));
  const writeReport = (head: string, { over = {}, binding = {}, each = {} }: { over?: object; binding?: object; each?: object } = {}) => writeFileSync(path.join(evidence, `${head}.vstack-report.json`), JSON.stringify({
    ...pins(head, binding), runtime, startedAt: ran, finishedAt: ran, outcome: 'BLOCKED', reasons: [{ code: 'CHECK_NOT_RUN', check: 'live.approval' }], checks: planned.map((check) => result(check, check.source === 'run' ? each : {})), ...over
  }));
  const github = (head: string): typeof gh => async (_cwd, args) => ({
    code: 0, stderr: '', stdout: args[0] === 'api' ? `${base}\n` : JSON.stringify({ number: 7, url, state: 'OPEN', isDraft: false, baseRefName: 'develop', headRefName: 'feature', baseRefOid: base, headRefOid: head, comments: [], reviews: [], statusCheckRollup: [] })
  });
  const read = async (head: string, on = true) => {
    const answer: JobVerification = await jobVerification({ projectRoot: repo, pr: { url, number: 7, state: 'open', checks: 'passed', merge: 'ready' } }, undefined, { git, gh: github(head) }, undefined, on);
    if (!('view' in answer)) throw new Error(answer.held);
    return answer;
  };
  const uses = async (head: string) => Object.fromEntries((await read(head)).uses!.map(({ check, use }) => [check, use]));

  it('shows a result of the same files as reused, and keeps the merge waiting for a run of its own', async () => {
    writeReport(first);
    const head = commit('Only the message is new');
    writePlan(head);
    const answer = await read(head);
    expect(answer.uses).toEqual([
      { check: 'offline.tests', use: 'reused', why: expect.any(String), from: { head: first, at: Date.parse(ran) } }, { check: 'static.lint', use: 'reused', why: expect.any(String), from: { head: first, at: Date.parse(ran) } },
      { check: 'live.approval', use: 'again', why: expect.any(String) }, { check: 'offline.rust', use: 'left-out', why: expect.any(String) }
    ]);
    // The same with the switch off, but for the list: it settles nothing.
    const { uses: none, ...off } = await read(head, false);
    expect(none).toBeUndefined();
    expect(answer.view).toEqual(off.view);
    expect(answer.view.develop).toBe('held');
    expect(openRequirements(answer.view).map(({ id }) => id)).toEqual(expect.arrayContaining(['offline.tests', 'static.lint']));
  });

  it.each(['package-lock.json', 'src/shared.ts', 'tests/fixtures/one.txt', 'tsconfig.json', 'docs/new.md'])('runs everything again once %s has changed', async (name) => {
    writeReport(first);
    save(name, '2\n');
    const head = commit('Another file');
    writePlan(head);
    expect(await uses(head)).toMatchObject({ 'offline.tests': 'again', 'static.lint': 'again' });
  });

  // What runs the check is only known once the repository is there.
  it.each<[string, () => Parameters<typeof writeReport>[1], RegExp]>([
    ['base', () => ({ binding: { base: 'a'.repeat(40) } }), /another commit of the target/], ['policy', () => ({ binding: { policySha256: '2'.repeat(64) } }), /policy has changed/], ['task', () => ({ binding: { taskSha256: '2'.repeat(64) } }), /task has changed/],
    ['engine', () => ({ over: { vstack: '0.3.1' } }), /Another version of the engine/], ['Node.js', () => ({ over: { runtime: { ...runtime, node: 'v1.0.0' } } }), /another version of Node/], ['Git', () => ({ over: { runtime: { ...runtime, git: 'git version 1' } } }), /another version of Git/],
    ['platform', () => ({ over: { runtime: { ...runtime, platform: 'aix' } } }), /another system/], ['processor', () => ({ over: { runtime: { ...runtime, arch: 'mips' } } }), /another kind of processor/],
    ['Node.js that nobody recorded', () => ({ over: { runtime: { ...runtime, node: undefined } } }), /Node\.js isn’t known/], ['container', () => ({ over: { runtime: { ...runtime, isolationImage: 'sha256:1' } } }), /No earlier run/]
  ])('runs again after a run with another %s, and says so', async (_what, report, why) => {
    writeReport(first, report());
    const head = commit('Only the message is new');
    writePlan(head);
    expect((await read(head)).uses!.filter(({ check }) => check !== 'offline.rust' && check !== 'live.approval')).toMatchObject([{ use: 'again', why: expect.stringMatching(why) }, { use: 'again', why: expect.stringMatching(why) }]);
  });

  it('says that a check ran for this commit, whatever came of it', async () => {
    writeReport(first, { each: { status: 'FAIL', exitCode: 1 }, over: { outcome: 'FAIL' } });
    writePlan(first);
    expect((await read(first)).uses).toMatchObject([{ use: 'ran', why: 'It ran for this commit and did not pass.' }, { use: 'ran' }, { use: 'again' }, { use: 'left-out' }]);
  });

  it('says nothing without a plan of this commit', async () => {
    writeReport(first);
    expect((await read(commit('Only the message is new'))).uses).toBeUndefined();
  });

  it('does not let a result that the engine took over settle a check, with the switch off too', async () => {
    writeReport(first, { each: { source: 'carried', carriedFrom: 'c'.repeat(40) } });
    writePlan(first);
    for (const on of [false, true]) {
      const { view } = await read(first, on);
      const item = view.requirements.find(({ id }) => id === 'static.lint')!;
      expect(item).toMatchObject({ state: 'open', reasons: [{ code: 'check-reused', detail: 'cccccccc' }] });
      expect(item.runs).toMatchObject([{ startedAt: null, finishedAt: null }]);
    }
    expect((await read(first)).uses!.find(({ check }) => check === 'static.lint')!.use).not.toBe('ran');
  });
});
