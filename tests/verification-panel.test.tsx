/**
 * What a job's card says about the records of its pull request: the real channel, files, Git and rules, down to the
 * words on the panel. Only GitHub is a stand-in. How the panel loads is in `bots-ui.test.tsx`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotService } from '../src/main/bots/service';
import { git, type gh } from '../src/main/git/exec';
import { registerBotHandlers } from '../src/main/handlers/bots';
import { jobVerification } from '../src/main/verification/job';
import { canonicalJson, policySchema, sha256 } from '../src/main/verification/records';
import type { JobReview, JobReviewRound } from '../src/shared/review';
import type { JobVerification, VerificationView } from '../src/shared/verification';

vi.mock('../src/renderer/src/api', () => ({ invoke: vi.fn(), invokeErrorMessage: String }));
vi.mock('../src/renderer/src/store/bots', () => ({ useBots: vi.fn() }));
vi.mock('../src/renderer/src/components/ui', () => ({ Button: () => null, Icon: () => null, Spinner: () => null }));
const { VerificationDetails } = await import('../src/renderer/src/components/bots/VerificationPanel');

const overlay = path.resolve(__dirname, '../.vstack');
/** The repository's own policy, with a rule that asks for nothing so that a plan here can be short. */
const own = policySchema.parse(JSON.parse(readFileSync(path.join(overlay, 'policy.json'), 'utf8')));
const policy = { ...own, rules: [...own.rules, { id: 'short', require: [] }] };
const policyText = JSON.stringify(policy);
const { developChecklist } = await import(/* @vite-ignore */ pathToFileURL(path.join(overlay, 'develop.mjs')).href) as {
  developChecklist(pr: unknown, plan: unknown, report: unknown): { blocked: string[]; evidence: string[]; advisory: string[] };
};

type Json = Record<string, unknown>;
let root: string;
let repo: string;
let evidence: string;
let base: string;
let helperBlob: string;
/** The ordinary change, and one that rewrites the policy and the helper. */
let heads: { feature: string; weak: string };
const run = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const save = (file: string, text: string): void => writeFileSync(path.join(repo, file), text);

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'vocs-verification-panel-'));
  repo = path.join(root, 'repo');
  evidence = path.join(repo, '.vstack-state', 'evidence');
  mkdirSync(path.join(repo, '.vstack'), { recursive: true });
  run('init', '-q', '-b', 'develop');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']] as const) run('config', key, value);
  save('.gitignore', '.vstack-state/\n');
  save('.vstack/policy.json', policyText);
  save('.vstack/develop.mjs', 'throw new Error("must not run");\n');
  run('add', '.');
  run('commit', '-qm', 'Base');
  base = run('rev-parse', 'HEAD');
  helperBlob = run('rev-parse', 'HEAD:.vstack/develop.mjs');
  run('switch', '-qc', 'feature');
  save('a.ts', 'export {};\n');
  run('add', '.');
  run('commit', '-qm', 'Change');
  const feature = run('rev-parse', 'HEAD');
  run('switch', '-qc', 'weak', 'develop');
  save('.vstack/policy.json', policyText.replace('"offline.changed-tests"', '"offline.easier"'));
  save('.vstack/develop.mjs', 'process.exit(0);\n');
  run('commit', '-qam', 'Weaken');
  heads = { feature, weak: run('rev-parse', 'HEAD') };
});
beforeEach(() => { rmSync(evidence, { recursive: true, force: true }); mkdirSync(evidence, { recursive: true }); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const at = '2026-12-30T10:00:00Z';
const url = 'https://github.com/example/app/pull/7';
const pass = { tests: 5, pass: 5, fail: 0, skipped: 0, cancelled: 0, todo: 0 };

interface World {
  branch?: 'feature' | 'weak';
  ids?: string[];
  checks?: Record<string, Json>;
  outcome?: string;
  /** Changes to the pins of plan and report, and to the recorded checklist. */
  pins?: Json;
  checklist?: Json;
  pr?: Json;
  review?: JobReview;
  records?: boolean;
}

/** Saves the records as the engine does, and answers as GitHub does. */
function world({ branch = 'feature', ids = ['static.lint', 'offline.changed-tests'], checks = {}, outcome = 'PASS', pins = {}, checklist = {}, pr = {}, review, records = true }: World = {}) {
  const head = heads[branch];
  const shared = {
    schemaVersion: 2, vstack: '0.3.0', profile: 'project', level: 'V1', policySource: { mode: 'base', path: '.vstack/policy.json' },
    binding: { base, candidate: head, patchId: 'patch', policySha256: sha256(policyText), taskSha256: 'f'.repeat(64), ...pins }
  };
  const planned = ids.map((id) => policy.checks.find((check) => check.id === id)!);
  const plan = { ...shared, checks: planned, rules: [{ id: 'short', require: [] }], approvals: [], reviews: [{ role: 'reviewer', agentAllowed: true }], violations: [], errors: [], reasons: [] };
  const results = planned.map((check) => ({
    id: check.id, kinds: check.kinds, source: check.source, definitionSha256: sha256(canonicalJson(check)), inputsSha256: '1'.repeat(64),
    ...(check.source === 'attested' ? { status: 'NOT_RUN' } : { status: 'PASS', exitCode: 0, signal: null, durationMs: 5, ...(check.report === 'junit' ? { counts: pass } : {}) }), ...checks[check.id]
  }));
  const report = {
    ...shared, runtime: { platform: 'win32', arch: 'x64', node: 'v22' }, startedAt: at, finishedAt: at, outcome, checks: results,
    reasons: results.flatMap(({ id, status }) => status === 'PASS' ? [] : [{ code: status === 'NOT_RUN' ? 'CHECK_NOT_RUN' : 'CHECK_FAILED', check: id }])
  };
  const [planText, reportText] = [JSON.stringify(plan), JSON.stringify(report)];
  const target = { baseRefName: 'develop', headRefName: branch, baseRefOid: base, headRefOid: head };
  const list = developChecklist(target, plan, report);
  if (records) {
    writeFileSync(path.join(evidence, `${branch}.plan.json`), planText);
    writeFileSync(path.join(evidence, `${branch}.vstack-report.json`), reportText);
    writeFileSync(path.join(evidence, `${branch}.develop.json`), JSON.stringify({
      schemaVersion: 1, helperBlob, planSha256: sha256(planText), reportSha256: sha256(reportText), exitCode: list.blocked.length ? 1 : list.evidence.length ? 2 : 0, output: { ...target, ...list }, ...checklist
    }));
  }
  const github = vi.fn<typeof gh>(async (_cwd, args) => ({
    code: 0, stderr: '', stdout: args[0] === 'api' ? `${base}\n` : JSON.stringify({
      number: 7, url, state: 'OPEN', isDraft: false, ...target, comments: [], reviews: [],
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'typecheck · test · build (ubuntu)', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: at, completedAt: at, detailsUrl: 'https://github.com/example/app/actions/runs/1/job/1' }], ...pr
    })
  }));
  return { github, review, head };
}

async function ask({ github, review, stands = new Map() }: ReturnType<typeof world> & { stands?: Map<string, string> }): Promise<JobVerification> {
  const job = { projectRoot: repo, pr: { url, number: 7, state: 'open' as const, checks: 'passed' as const, merge: 'ready' as const } };
  const handlers = new Map<string, (request: unknown) => Promise<unknown>>();
  const bots = { start: async () => undefined, verification: () => jobVerification(job, review, { git, gh: github }, async () => stands) };
  registerBotHandlers({ deps: { bots: bots as unknown as BotService }, handle: (channel: string, answer: (request: unknown) => Promise<unknown>) => { handlers.set(channel, answer); } } as unknown as Parameters<typeof registerBotHandlers>[0]);
  return await handlers.get('bots:verification')!({ id: 'job_1' }) as JobVerification;
}

/** The panel as words: one text per source, per open item with who can act, per settled item and per decision. */
async function panel(options?: World) {
  const answer = await ask(world(options));
  if (!('view' in answer)) throw new Error(answer.held);
  const html = renderToStaticMarkup(<VerificationDetails view={answer.view} />);
  const words = (part: string) => part.replace(/<[^>]+>/g, ' ').replaceAll('&#x27;', '’').replaceAll('&quot;', '"').replaceAll('&amp;', '&').replace(/\s+/g, ' ').trim();
  const sources = Object.fromEntries([...html.matchAll(/<section data-tone="(\w+)" aria-label="([^"]+)">(.*?)<\/section>/g)].map(([, tone, name, text]) => [name, `${tone}: ${words(text!)}`]));
  const items: Record<string, { actor: string | undefined; state: string; text: string }> = {};
  for (const block of html.split(/(?=<section class="verify-group")|(?=<details)/)) {
    const actor = /^<section[^>]*data-actor="(\w+)"/.exec(block)?.[1];
    for (const [, id, state, text] of block.matchAll(/data-testid="verification-item" data-id="([^"]+)" data-state="(\w+)">(.*?)<\/li>/g)) items[id!] = { actor, state: state!, text: words(text!) };
  }
  const decisions = [...html.matchAll(/data-testid="verification-decision" data-counts="(\w+)">(.*?)<\/li>/g)].map(([, counts, text]) => `${counts}: ${words(text!)}`);
  return { view: answer.view as VerificationView, sources, items, decisions, line: words(/verification-decision-line">(.*?)<\/div>/.exec(html)![1]!) };
}

const round = (over: Partial<JobReviewRound> = {}): JobReviewRound => ({ id: 'rev_1', axis: 'standards', round: 1, why: 'first', status: 'passed', head: heads.feature, target: { name: 'develop', sha: base }, independence: 'same', findings: [], endedAt: Date.parse(at), ...over });
const spec = (over: Partial<JobReviewRound> = {}): JobReviewRound => round({ id: 'spec_1', axis: 'spec', ...over });
const NO_CRITERIA = 'No criteria were given to check it against.';
/** As the app does it: the newest review of each reviewer stands, and one that never ran says why. */
const reviewed = (...rounds: JobReviewRound[]): JobReview => ({
  jobId: 'job_1', repair: false, used: rounds.length, most: 9, rounds,
  axes: (['standards', 'spec'] as const).map((axis) => { const last = rounds.findLast((entry) => entry.axis === axis); return { axis, ...(last ? { id: last.id } : { why: NO_CRITERIA }) }; })
});
const waiver = (head: string, over: Json = {}) => ({
  id: 'c1', url: `${url}#issuecomment-1`, author: { login: 'owner' }, authorAssociation: 'OWNER', createdAt: at, includesCreatedEdit: false, isMinimized: false,
  body: `I waive this check for ${head}:\n\n- live.approval: no paid run today\n\nAccepted risk: the live approval path is untested.`, ...over
});

it('E13: exit zero with zero tests is open for the job, beside an engine that says PASS', async () => {
  const { sources, items, line } = await panel({ checks: { 'offline.changed-tests': { counts: { ...pass, tests: 0, pass: 0 } } } });
  expect(sources['Engine outcome']).toMatch(/PASS 0 tests run, 0 skipped/);
  expect(sources['Develop checklist']).toContain('Clear');
  expect(items['offline.changed-tests']).toMatchObject({ actor: 'job', state: 'open' });
  expect(items['offline.changed-tests']!.text).toMatch(/engine PASS .*0 run, 0 skipped.*no test ran\. That is not a pass\./);
  expect(line).toMatch(/^Develop decision: Held · \d+ open/);
});

it('E13: an unrecorded number of tests is called unknown, never zero', async () => {
  const { sources, items } = await panel({ checks: { 'offline.changed-tests': { counts: undefined } } });
  expect(sources['Engine outcome']).toContain('Tests unknown in 1 check');
  expect(items['offline.changed-tests']!.text).toContain('tests unknown');
  expect(items['offline.changed-tests']!.text).not.toMatch(/\b0 run/);
});

it('E14: a change to policy and helper waits for the owner, and records made with them count for nothing', async () => {
  const own = run('rev-parse', `${heads.weak}:.vstack/develop.mjs`);
  const { view, sources, items } = await panel({ branch: 'weak', pins: { policySha256: '2'.repeat(64) }, checklist: { helperBlob: own } });
  expect(view.trusted).toEqual({ policySha256: sha256(policyText), helperBlob });
  expect(items['hold:policy']).toMatchObject({ actor: 'owner', state: 'open' });
  expect(items.plan!.text).toContain('made with a policy that is not the one on the target branch');
  expect(items.checklist!.text).toContain('made with a helper that is not the one on the target branch');
  // What they claim is shown, in no colour of success.
  expect(sources['Engine outcome']).toMatch(/^unknown: .*PASS .*counts for nothing/);
  expect(sources['Develop checklist']).toMatch(/^unknown: .*Clear .*counts for nothing/);
});

it('E18: skipped tests are counted and stay open until compared, and a skip elsewhere is the job’s', async () => {
  const some = { ...pass, tests: 6, skipped: 1 };
  const mixed = { status: 'FAIL', reason: 'MISSING_OR_INCOMPLETE_TEST_SUMMARY', counts: some };
  const { sources, items } = await panel({ ids: ['static.lint', 'offline.changed-tests', 'offline.static-checks'], outcome: 'FAIL', checks: { 'offline.changed-tests': mixed, 'offline.static-checks': mixed } });
  expect(sources['Engine outcome']).toMatch(/^bad: .*FAIL .*10 tests run, 2 skipped/);
  expect(items['offline.changed-tests']).toMatchObject({ actor: 'outside', state: 'open' });
  expect(items['offline.changed-tests']!.text).toMatch(/engine FAIL .*5 run, 1 skipped.*have not been compared with the target branch/);
  expect(items['offline.static-checks']).toMatchObject({ actor: 'job', state: 'open' });
  expect(items['offline.static-checks']!.text).toMatch(/engine FAIL .*No test failed\..*The develop checklist is blocked: offline\.static-checks/);
});

it('E18: a FAIL that comes from skips alone, beside a checklist that blocks nothing, stays a FAIL and says so', async () => {
  // As on PR 1052 and 1054: exit code 0, no test failed, and the helper ended with 2.
  const mixed = (pass: number, skipped: number) => ({ status: 'FAIL', reason: 'MISSING_OR_INCOMPLETE_TEST_SUMMARY', counts: { tests: pass + skipped, pass, fail: 0, skipped, cancelled: 0, todo: 0 } });
  const real = { ids: ['static.lint', 'offline.changed-tests', 'offline.changed-tests-2', 'review.prose', 'e2e.git', 'live.electron'], outcome: 'FAIL', checks: { 'offline.changed-tests': mixed(1957, 32), 'offline.changed-tests-2': mixed(2200, 86) } };
  const { view, sources, items, line } = await panel(real);
  expect(view.engine.outcome).toBe('FAIL');
  expect(sources['Engine outcome']).toMatch(/^bad: .*FAIL No test failed\. It says FAIL because tests were skipped\. 4157 tests run, 118 skipped/);
  expect(sources['Develop checklist']).toMatch(/^open: .*Evidence needed Nothing is blocked\. 4 items need evidence\./);
  expect(items['offline.changed-tests']).toMatchObject({ actor: 'outside', state: 'open' });
  expect(items['offline.changed-tests']!.text).toMatch(/engine FAIL .*1957 run, 32 skipped.*No test failed\. The engine says FAIL because tests were skipped\..*have not been compared/);
  expect(items).toMatchObject({ 'review.prose': { actor: 'reviewer', state: 'open' }, 'e2e.git': { actor: 'job', state: 'open' }, 'live.electron': { actor: undefined, state: 'advisory' } });
  // The record is usable; that is not to say its list is clear.
  expect(items.checklist!.text).toBe('Develop checklist Found, for this commit');
  expect(items['e2e.git']!.text).toContain('No run of this check is recorded.');
  expect(line).toContain('Develop decision: Held');
  // One real failure, and the sentence is gone from the summary.
  const broken = await panel({ ...real, checks: { ...real.checks, 'offline.changed-tests-2': { ...mixed(2200, 86), exitCode: 1, counts: { tests: 2287, pass: 2200, fail: 1, skipped: 86, cancelled: 0, todo: 0 } } } });
  expect(broken.sources['Engine outcome']).not.toContain('No test failed');
  expect(broken.sources['Develop checklist']).toMatch(/^bad: .*Blocked/);
  expect(broken.items['offline.changed-tests-2']).toMatchObject({ actor: 'job', text: expect.stringMatching(/1 failed.*This check failed\./) });
});

it('E18: without a recorded checklist the same FAIL is still explained, and the checklist is unknown', async () => {
  world({ outcome: 'FAIL', checks: { 'offline.changed-tests': { status: 'FAIL', reason: 'MISSING_OR_INCOMPLETE_TEST_SUMMARY', counts: { ...pass, tests: 6, skipped: 1 } } } });
  rmSync(path.join(evidence, 'feature.develop.json'));
  const { sources, items } = await panel({ records: false });
  expect(sources['Engine outcome']).toMatch(/^bad: .*FAIL No test failed\./);
  expect(sources['Develop checklist']).toMatch(/^unknown: .*Unknown/);
  expect(items['offline.changed-tests']!.text).toContain('No test failed.');
  expect(items['offline.changed-tests']!.text).not.toContain('This check failed.');
});

it('E19: a waiver counts for its own commit and is shown as waived, an old or foreign one is shown as not counting', async () => {
  const ids = ['static.lint', 'live.approval'];
  const own = await panel({ ids, outcome: 'BLOCKED', pr: { comments: [waiver(heads.feature)] } });
  expect(own.items['live.approval']).toMatchObject({ actor: undefined, state: 'waived' });
  expect(own.items['live.approval']!.text).toMatch(/Waived by owner .*engine NOT_RUN .*The check has still not run\./);
  expect(own.sources['Engine outcome']).toMatch(/^bad: .*BLOCKED/);
  for (const [comment, why] of [[waiver(heads.weak), 'It was made for another commit.'], [waiver(heads.feature, { authorAssociation: 'NONE' }), 'Only the repository owner can waive a check.']] as const) {
    const { items, decisions } = await panel({ ids, outcome: 'BLOCKED', pr: { comments: [comment] } });
    expect(items['live.approval']).toMatchObject({ actor: 'owner', state: 'open' });
    expect(decisions).toEqual([expect.stringMatching(/^false: Waiver of live\.approval: yes by owner .*Doesn’t count/)]);
    expect(decisions[0]).toContain(why);
  }
});

it('E20: a clear checklist beside running CI, no review and no proof is held, with who can act on each', async () => {
  const running = await panel({ pr: { statusCheckRollup: [{ __typename: 'CheckRun', name: 'typecheck · test · build (ubuntu)', workflowName: 'CI', status: 'IN_PROGRESS', conclusion: '', startedAt: at }] } });
  expect(running.sources).toMatchObject({ 'Develop checklist': expect.stringMatching(/^good: .*Clear/), 'Hosted CI': expect.stringMatching(/^open: .*Running/), 'People’s decisions': expect.stringMatching(/^open: .*0 of 2 given/) });
  expect(Object.fromEntries(Object.entries(running.items).filter(([, { state }]) => state === 'open').map(([id, { actor }]) => [id, actor]))).toEqual({
    'ci:typecheck · test · build (ubuntu)': 'github', review: 'reviewer', 'independent-verification': 'verifier'
  });
  expect(running.line).toBe('Develop decision: Held · 3 open. It doesn’t change the engine’s outcome and is not permission to merge.');
  // Passed, but nobody knows on which target: not green.
  const passed = await panel();
  expect(passed.sources['Hosted CI']).toMatch(/^unknown: .*Passed, target unconfirmed/);
  expect(passed.items['ci:typecheck · test · build (ubuntu)']).toMatchObject({ actor: 'outside', state: 'open' });
});

it('R10: the app’s same-family review counts on develop and says what it is, and stays open where another family is required', async () => {
  const own = await panel({ review: reviewed(round(), spec()) });
  expect(own.items.review).toMatchObject({ state: 'met', text: expect.stringMatching(/Met by The app’s Standards reviewer, The app’s Spec reviewer .*same model family as the builder/) });
  expect(own.items['independent-verification']!.text).toContain('A read-only review does not repeat the proof.');
  expect(own.decisions).toEqual(['Standards', 'Spec'].map((name) => expect.stringMatching(new RegExp(`^true: Review: yes by The app’s ${name} reviewer \\(an agent\\) .*Counts · Same model family .*Compared with develop at`))));
  const strict = await panel({ pr: { baseRefName: 'master' }, review: reviewed(round({ target: { name: 'master', sha: base } }), spec({ target: { name: 'master', sha: base } })) });
  expect(strict.items.review).toMatchObject({ actor: 'reviewer', state: 'open' });
  expect(strict.items.review!.text).toContain('A different model family is required here.');
  expect(strict.line).toContain('Not judged here');
});

it('takes the app’s review only for its commit and target, with its report intact, and lets the last round decide', async () => {
  const state = async (...rounds: JobReviewRound[]) => { const { items } = await panel({ review: reviewed(...rounds, spec()) }); return items.review!; };
  const changes = round({ status: 'changes' });
  expect(await state(changes)).toMatchObject({ actor: 'job', state: 'open' });
  expect(await state(changes, round({ id: 'rev_2', round: 2, endedAt: Date.parse(at) + 1000 }))).toMatchObject({ state: 'met' });
  expect(await state(round(), round({ id: 'rev_2', status: 'changes', endedAt: Date.parse(at) + 1000 }))).toMatchObject({ state: 'open' });
  for (const over of [{ head: heads.weak }, { target: { name: 'main', sha: base } }, { unverifiable: true }, { status: 'inconclusive' }, { status: 'running' }, { status: 'interrupted' }] as Partial<JobReviewRound>[]) {
    expect(await state(round(over)), JSON.stringify(over)).toMatchObject({ actor: 'reviewer', state: 'open' });
  }
});

it('lets no reviewer of the app speak for another: each question has to be answered on this commit', async () => {
  const asked = (axis: 'standards' | 'spec', over: Partial<JobReviewRound>, seconds: number) => round({ id: `rev_${axis}_${seconds}`, axis, startedAt: Date.parse(at), endedAt: Date.parse(at) + seconds * 1000, ...over });
  const state = async (...rounds: JobReviewRound[]) => { const { items } = await panel({ review: reviewed(...rounds) }); return items.review!; };
  expect(await state(asked('standards', {}, 1), asked('spec', {}, 2))).toMatchObject({ state: 'met' });
  expect(await state(asked('standards', { status: 'changes' }, 1), asked('spec', {}, 2))).toMatchObject({ actor: 'job', state: 'open' });
  for (const status of ['running', 'queued', 'interrupted', 'stopped', 'inconclusive'] as const) {
    const over = status === 'running' || status === 'queued' ? { status, endedAt: undefined } : { status };
    const item = await state(asked('standards', {}, 1), asked('spec', over, 2));
    expect(item, status).toMatchObject({ actor: 'reviewer', state: 'open' });
    expect(item.text).toContain('A review has not given a clear result.');
  }
});

it('says why a reviewer was left out, and does not take that for a yes', async () => {
  const alone = await panel({ review: reviewed(round()) });
  expect(alone.items.review).toMatchObject({ actor: 'reviewer', state: 'open', text: expect.stringContaining(`It was left out. The app’s Spec reviewer: ${NO_CRITERIA}`) });
  expect(alone.sources['People’s decisions']).toContain('0 of 2 given');
  expect(alone.decisions).toEqual([expect.stringMatching(/^false: Review: yes by The app’s Standards reviewer/)]);
  // A person's review is about the whole change; the reason stays to read.
  const person = { id: 'r', author: { login: 'reviewer' }, authorAssociation: 'MEMBER', state: 'APPROVED', submittedAt: at, commit: { oid: heads.feature } };
  expect((await panel({ review: reviewed(round()), pr: { reviews: [person] } })).items.review).toMatchObject({ state: 'met', text: expect.stringContaining(NO_CRITERIA) });
});

it('lets only the review under the present criteria decide', async () => {
  const under = async (...later: Partial<JobReviewRound>[]) => (await panel({ review: reviewed(round(), spec(), ...later.map((over, n) => spec({ id: `spec_${n + 2}`, why: 'criteria', endedAt: Date.parse(at) + 1000 * (n + 1), ...over }))) })).items.review!;
  expect(await under({})).toMatchObject({ state: 'met' });
  expect(await under({ status: 'changes' })).toMatchObject({ actor: 'job', state: 'open' });
  for (const status of ['running', 'stopped', 'inconclusive'] as const) expect(await under({ status, ...(status === 'running' ? { endedAt: undefined } : {}) }), status).toMatchObject({ actor: 'reviewer', state: 'open' });
  expect(await under({ status: 'changes' }, {})).toMatchObject({ state: 'met' });
});

it('shows a pass the app lets stand from an earlier commit as just that: the review of this commit stays open for a person', async () => {
  const kept = 'Not rechecked: the repair changed no file of the reviewed commit, and none that this review had read.';
  const review = (over: Partial<JobReviewRound> = {}): JobReview => {
    const [one, two] = [round({ head: heads.weak, ...over }), spec({ round: 2, why: 'recheck' })];
    return { ...reviewed(one, two), axes: [{ axis: 'standards', id: one.id, why: kept }, { axis: 'spec', id: two.id }] };
  };
  const { items, sources, decisions } = await panel({ review: review() });
  // Open, but not only a person can settle it: the reviewer can be sent to this commit.
  expect(items.review).toMatchObject({ actor: 'reviewer', state: 'open' });
  expect(items.review!.text).toContain(`The app’s Standards reviewer: passed for commit ${heads.weak.slice(0, 8)}. ${kept} Press Review on the job’s card to have it look at this commit. The project asks for a review of this commit.`);
  expect(sources['People’s decisions']).toContain('0 of 2 given');
  expect(decisions).toEqual([expect.stringMatching(/^false: .*Standards.*made for another commit/), expect.stringMatching(/^false: .*Spec/)]);
  // A person's review of this commit settles it, one of the older commit does not.
  const person = (oid: string) => ({ id: 'r', author: { login: 'reviewer' }, authorAssociation: 'MEMBER', state: 'APPROVED', submittedAt: at, commit: { oid } });
  expect((await panel({ review: review(), pr: { reviews: [person(heads.feature)] } })).items.review!.state).toBe('met');
  expect((await panel({ review: review(), pr: { reviews: [person(heads.weak)] } })).items.review!.state).toBe('open');
  // A pass whose report is gone, or against another target, is not even called one that stands.
  for (const over of [{ unverifiable: true }, { target: { name: 'develop', sha: heads.weak } }]) {
    const other = (await panel({ review: review(over) })).items.review!;
    expect(other).toMatchObject({ actor: 'reviewer', state: 'open' });
    expect(other.text).not.toContain('Press Review');
  }
});

it('N06: counts a review made on another tip only where the app worked out that it survives, and says why', async () => {
  const older = reviewed(round({ target: { name: 'develop', sha: heads.weak } }), spec());
  const see = async (stands: Map<string, string>) => {
    const answer = await ask({ ...world({ review: older }), stands });
    if (!('view' in answer)) throw new Error(answer.held);
    return { item: answer.view.requirements.find(({ id }) => id === 'review')!, said: answer.view.decisions.find(({ decision }) => decision.id === 'rev_1')! };
  };
  expect(await see(new Map())).toMatchObject({ item: { state: 'open' }, said: { counts: false } });
  expect(await see(new Map([['rev_1', 'Still valid: no shared files']]))).toMatchObject({ item: { state: 'met' }, said: { counts: true, decision: { subject: { head: heads.feature }, limits: ['Still valid: no shared files'] } } });
  // It never makes up for a finding or a missing report.
  for (const over of [{ status: 'changes' as const }, { unverifiable: true }]) {
    const answer = await ask({ ...world({ review: reviewed(round(over), spec()) }), stands: new Map([['rev_1', 'x']]) });
    expect('view' in answer && answer.view.requirements.find(({ id }) => id === 'review')?.state, JSON.stringify(over)).toBe('open');
  }
});

it('N08: counts hosted CI once the commit it tested is confirmed to have this head and this base as parents', async () => {
  const merge = 'c'.repeat(40);
  const ci = async (run: number, parents: string[]) => {
    const made = world({ pr: { statusCheckRollup: [{ __typename: 'CheckRun', name: 'typecheck · test · build (ubuntu)', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: at, completedAt: at, detailsUrl: `https://github.com/example/app/actions/runs/${run}/job/1` }] } });
    const before = made.github.getMockImplementation()!;
    made.github.mockImplementation(async (cwd, args) => {
      const target = args.find((arg) => arg.startsWith('repos/')) ?? '';
      const said = (value: unknown) => ({ code: 0, stderr: '', stdout: typeof value === 'string' ? value : JSON.stringify(value) });
      if (target.endsWith('/logs')) return said(`x [command]git log -1 --format=%H\nx ${merge}\n`);
      if (target.includes('/jobs')) return said({ jobs: [{ id: 1, conclusion: 'success' }] });
      if (target.includes('/actions/runs/')) return said({ event: 'pull_request', head_sha: made.head });
      if (target.includes('/git/commits/')) return said({ parents: parents.map((sha) => ({ sha })) });
      return before(cwd, args);
    });
    const answer = await ask(made);
    if (!('view' in answer)) throw new Error(answer.held);
    return answer.view.requirements.find(({ id }) => id.startsWith('ci:'))!;
  };
  expect(await ci(901, [base, heads.feature])).toMatchObject({ state: 'met' });
  expect(await ci(902, [heads.weak, heads.feature])).toMatchObject({ state: 'open', reasons: [{ code: 'ci-other-base' }] });
  expect(await ci(903, [base, heads.weak])).toMatchObject({ state: 'open', reasons: [{ code: 'ci-base-unknown' }] });
});

it('finds the newest records that are about this commit, whatever they are called, and shows an outdated one as outdated', async () => {
  world();
  const [plan, report] = ['plan', 'vstack-report'].map((kind) => readFileSync(path.join(evidence, `feature.${kind}.json`), 'utf8')) as [string, string];
  rmSync(evidence, { recursive: true, force: true });
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'mine.plan.json'), plan);
  writeFileSync(path.join(evidence, 'mine.vstack-report.json'), report);
  writeFileSync(path.join(evidence, 'later.vstack-report.json'), JSON.stringify({ ...JSON.parse(report) as Json, finishedAt: '2026-12-30T12:00:00Z', outcome: 'BLOCKED' }));
  writeFileSync(path.join(evidence, 'broken.vstack-report.json'), '{');
  expect((await panel({ records: false })).view.engine).toMatchObject({ outcome: 'BLOCKED', current: true });
  rmSync(evidence, { recursive: true, force: true });
  mkdirSync(evidence, { recursive: true });
  writeFileSync(path.join(evidence, 'feature.vstack-report.json'), report.replaceAll(heads.feature, heads.weak));
  const old = await panel({ records: false });
  expect(old.sources['Engine outcome']).toMatch(/^unknown: .*PASS .*counts for nothing/);
  expect(old.items.report!.text).toContain('for another commit or another base');
});

it('says unknown without records or GitHub, and claims nothing about a project without such a policy', async () => {
  const bare = await panel({ records: false });
  expect(bare.sources).toMatchObject({ 'Engine outcome': expect.stringMatching(/^unknown: .*Unknown/), 'Develop checklist': expect.stringMatching(/^unknown: .*Unknown/) });
  const setup = world();
  setup.github.mockResolvedValue({ code: 1, stdout: '', stderr: 'offline' });
  const silent = await ask(setup);
  const html = renderToStaticMarkup(<VerificationDetails view={(silent as { view: VerificationView }).view} />);
  expect(html.match(/data-tone="unknown"/g)).toHaveLength(4);
  expect(html).not.toMatch(/data-tone="good"/);
  expect(html).toContain('data-actor="outside"');
  const first = run('commit-tree', run('mktree'), '-m', 'Empty');
  expect(await ask(world({ pr: { baseRefOid: first } }))).toEqual({ held: expect.stringContaining('has no verification policy with a develop checklist') });
});

describe('nothing that is over, unclear or about something else is shown as good', () => {
  const later = '2026-12-30T11:00:00Z';
  const ids = ['static.lint', 'live.approval'];

  it('takes a waiver back when the owner writes so, or answers again without the accepted risk', async () => {
    const note = (body: string) => waiver('', { id: 'c2', url: `${url}#issuecomment-2`, createdAt: later, body });
    const after = async (...comments: object[]) => { const { items, decisions } = await panel({ ids, outcome: 'BLOCKED', pr: { comments } }); return [items['live.approval']!.state, decisions.some((text) => text.startsWith('true'))]; };
    const yes = waiver(heads.feature);
    expect(await after(yes)).toEqual(['waived', true]);
    for (const body of [`I do not waive live.approval for ${heads.feature}.`, 'This is not waived after all.', `I waive this for ${heads.feature}:\n\n- live.approval: no budget`]) expect(await after(yes, note(body)), body).toEqual(['open', false]);
    // About another commit or check, or somebody else's words, it takes nothing back.
    for (const body of [`I do not waive live.approval for ${heads.weak}.`, 'I do not waive live.packaged-update.', '> I do not waive live.approval.\n\nWho wrote this?']) expect(await after(yes, note(body)), body).toEqual(['waived', true]);
    expect(await after(waiver(heads.feature, { author: null }))).toEqual(['open', false]);
  });

  it('lets a later no or a dismissal on GitHub end the same person’s approval', async () => {
    const said = (state: string, submittedAt: string) => ({ id: state, author: { login: 'reviewer' }, authorAssociation: 'MEMBER', state, submittedAt, commit: { oid: heads.feature } });
    expect(await panel({ pr: { reviews: [said('APPROVED', at)] } })).toMatchObject({ items: { review: { state: 'met' } }, decisions: [expect.stringMatching(/^true/)] });
    for (const state of ['CHANGES_REQUESTED', 'DISMISSED']) {
      const { items, decisions } = await panel({ pr: { reviews: [said('APPROVED', at), said(state, later)] } });
      expect(items.review!.state, state).toBe('open');
      expect(decisions[0], state).toMatch(/^false: Review: yes by reviewer/);
    }
  });

  it('counts no review of the app that compared another target, never ended, or whose recheck has lost its report', async () => {
    const met = async (...rounds: JobReviewRound[]) => { const { items, sources } = await panel({ review: reviewed(...rounds, spec()) }); return [items.review!.state, items.review!.actor, sources['People’s decisions']!.includes('1 of 2 given')]; };
    expect(await met(round())).toEqual(['met', undefined, true]);
    const old = round({ target: { name: 'develop', sha: heads.weak } });
    for (const rounds of [[old], [round({ endedAt: undefined })], [round(), round({ id: 'rev_2', endedAt: Date.parse(later), unverifiable: true })]]) expect(await met(...rounds)).toEqual(['open', 'reviewer', false]);
    // The other reviewer has only answered for an older commit.
    const { items } = await panel({ review: reviewed(spec({ head: heads.weak }), round()) });
    expect(items.review).toMatchObject({ actor: 'reviewer', state: 'open', text: expect.stringContaining('The app’s Spec reviewer has not given a clear answer for this commit.') });
  });

  it('shows no green outcome or checklist once the target moved, or while a check of theirs is open', async () => {
    const tones = async (options: World, tip?: string) => {
      const setup = world(options);
      const answer = setup.github.getMockImplementation()!;
      if (tip !== undefined) setup.github.mockImplementation(async (cwd, args, ...rest) => args[0] === 'api' ? { code: tip ? 0 : 1, stdout: tip, stderr: '' } : answer(cwd, args, ...rest));
      const html = renderToStaticMarkup(<VerificationDetails view={(await ask(setup) as { view: VerificationView }).view} />);
      return [...html.matchAll(/data-tone="(\w+)"/g)].slice(0, 2).map(([, tone]) => tone);
    };
    expect(await tones({})).toEqual(['good', 'good']);
    expect(await tones({}, heads.weak)).toEqual(['unknown', 'unknown']);
    expect(await tones({}, '')).toEqual(['unknown', 'unknown']);
    for (const over of [{ counts: { ...pass, tests: 0, pass: 0 } }, { exitCode: 1 }, { counts: { ...pass, tests: 6, cancelled: 1 } }]) expect(await tones({ checks: { 'offline.changed-tests': over } }), JSON.stringify(over)).toEqual(['open', 'open']);
  });

  it('takes a newer file of the branch that can’t be read, or the worse of two that ended together, over a pass', async () => {
    world();
    const file = (name: string) => path.join(evidence, `${name}.vstack-report.json`);
    const good = readFileSync(file('feature'), 'utf8');
    writeFileSync(file('other'), good);
    for (const broken of ['{', '']) {
      writeFileSync(file('feature'), broken);
      utimesSync(file('other'), 1000, 1000);
      expect((await panel({ records: false })).sources['Engine outcome'], broken).toMatch(/^unknown/);
      // An old broken one hides nothing.
      utimesSync(file('feature'), 500, 500);
      expect((await panel({ records: false })).sources['Engine outcome'], broken).toContain('PASS');
    }
    for (const [name, outcome] of [['feature', 'PASS'], ['a', 'BLOCKED'], ['z', 'BLOCKED']] as const) writeFileSync(file(name), good.replace('"outcome":"PASS"', `"outcome":"${outcome}"`));
    expect((await panel({ records: false })).view.engine.outcome).toBe('BLOCKED');
  });

  it('takes no answer of GitHub about another pull request, and no success without an end', async () => {
    expect((await panel({ pr: { url: 'https://github.com/example/app/pull/99' } })).items['pull-request']).toMatchObject({ actor: 'outside', state: 'open' });
    const endless = await panel({ pr: { statusCheckRollup: [{ __typename: 'CheckRun', name: 'typecheck · test · build (ubuntu)', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: at, completedAt: null }] } });
    expect(endless.sources['Hosted CI']).toMatch(/^open: .*Running/);
  });
});

it('only reads: no writing command goes to Git or GitHub, and nothing in the checkout changes', async () => {
  const setup = world();
  const before = [run('status', '--porcelain'), run('for-each-ref'), readdirSync(evidence).join()];
  await ask(setup);
  expect(setup.github.mock.calls.map(([, args]) => args.slice(0, 2).join(' ')).sort()).toEqual(['api repos/example/app/actions/runs/1', 'api repos/example/app/actions/runs/1/jobs?per_page=100', 'api repos/example/app/commits/develop', 'pr view']);
  expect(setup.github.mock.calls.flatMap(([, args]) => args)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(?:-X|--method|-f|-F|--input)$/)]));
  expect([run('status', '--porcelain'), run('for-each-ref'), readdirSync(evidence).join()]).toEqual(before);
});
