/** Only the newest result of each check counts, and doubt keeps the cautious answer: a bot may merge on "passed". */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { runCapture } = vi.hoisted(() => ({ runCapture: vi.fn() }));
vi.mock('../src/main/runtime', () => ({ which: (name: string) => name, runCapture }));

import { branchGitState, gitPrFacts } from '../src/main/git';

const url = 'https://github.com/acme/desktop/pull/7';
const head = 'a'.repeat(40);
const CI = 11, ENGINE = 22;

interface Run { number: number; workflow?: number; event?: string; attempt?: number; status?: string }
const suite = ({ number, workflow = CI, event = 'pull_request', attempt = 1, status = 'COMPLETED' }: Run) =>
  ({ databaseId: number * 10, status, workflowRun: { runNumber: number, runAttempt: attempt, event, workflow: { databaseId: workflow } } });
const at = (minute: number) => `2026-12-27T09:${String(minute).padStart(2, '0')}:00Z`;
/** One check run as the commit query answers; `result` is its conclusion, or its status while it runs. */
const check = (name: string, result: string, run: Run, minutes: readonly [number, number] = [run.number, run.number + 1]) => {
  const running = ['QUEUED', 'IN_PROGRESS'].includes(result);
  return { __typename: 'CheckRun', name, status: running ? result : 'COMPLETED', conclusion: running ? null : result, startedAt: at(minutes[0]), completedAt: running ? null : at(minutes[1]), checkSuite: suite(run) };
};
const status = (context: string, state: string, minute: number, login: string | null = 'deployer') =>
  ({ __typename: 'StatusContext', context, state, createdAt: at(minute), creator: login ? { login } : null });

type Entry = ReturnType<typeof check> | ReturnType<typeof status>;
/** What `gh pr view` prints for the same entries: no run, event or attempt. */
const listed = (entry: Entry) => ('context' in entry ? { __typename: entry.__typename, context: entry.context, state: entry.state, startedAt: entry.createdAt }
  : { __typename: entry.__typename, name: entry.name, workflowName: 'CI', status: entry.status, conclusion: entry.conclusion ?? '', startedAt: entry.startedAt, completedAt: entry.completedAt });

const PAGE = 100;
let entries: Entry[];
let runs: ReturnType<typeof suite>[];
let answer: (page: { data: unknown }) => { code: number; stdout: string };
let queries: { query: string; variables: Record<string, unknown> }[];

beforeEach(() => {
  entries = [];
  runs = [];
  queries = [];
  answer = (page) => ({ code: 0, stdout: JSON.stringify(page) });
  runCapture.mockReset().mockImplementation(async (_bin: string, args: string[], options: { input?: string }) => {
    if (args[0] === 'api' && args.includes('graphql')) {
      const request = JSON.parse(options.input!) as (typeof queries)[number];
      queries.push(request);
      const from = Number(request.variables.after ?? 0);
      const contexts = { totalCount: entries.length, pageInfo: { hasNextPage: from + PAGE < entries.length, endCursor: String(from + PAGE) }, nodes: entries.slice(from, from + PAGE) };
      return { stderr: '', ...answer({ data: { repository: { object: { checkSuites: { nodes: runs }, statusCheckRollup: { contexts } } } } }) };
    }
    if (args[0] === 'api') return { code: 0, stdout: '[]', stderr: '' };
    const view = { number: 7, url, state: 'OPEN', isDraft: false, headRefOid: head, headRefName: 'fix', baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', comments: [], reviews: [], statusCheckRollup: entries.map(listed) };
    // A list only has the first page of each.
    return { code: 0, stdout: JSON.stringify(args[1] === 'list' ? [{ ...view, statusCheckRollup: view.statusCheckRollup.slice(0, PAGE) }] : view), stderr: '' };
  });
});

/** The answer both callers give: the bots' and the sidebar's. */
const checksOf = async (...now: Entry[]) => {
  entries = now;
  const facts = await gitPrFacts({ url });
  const session = (await branchGitState('C:/app', 'fix', { prRefs: [{ repo: 'acme/desktop', number: 7 }] })).pullRequest;
  expect(session).toMatchObject({ checks: facts!.checks, merge: facts!.merge });
  expect(facts!.merge).toBe(facts!.checks === 'passed' ? 'ready' : 'unknown');
  return facts!.checks;
};

const old: Run = { number: 14 }, newer: Run = { number: 15 };

describe('a newer run of the same workflow on the same commit', () => {
  /** PR 995: a push and an edit of the description one second apart. */
  const cancelled = [check('tests', 'CANCELLED', old), check('smoke', 'CANCELLED', old), check('summary', 'FAILURE', old)];

  it('replaces the cancelled run of PR 995', async () => {
    expect(await checksOf(...cancelled, check('tests', 'SUCCESS', newer), check('smoke', 'SKIPPED', newer), check('summary', 'SUCCESS', newer))).toBe('passed');
    expect(queries[0]!.variables).toMatchObject({ owner: 'acme', name: 'desktop', oid: head });
    for (const field of ['runNumber', 'runAttempt', 'event', 'workflow', 'totalCount', 'hasNextPage', 'creator']) expect(queries[0]!.query).toContain(field);
  });

  it('is waited for while its summary, or any of it, is not listed yet', async () => {
    runs = [suite(old), suite({ ...newer, status: 'IN_PROGRESS' })];
    expect(await checksOf(...cancelled, check('tests', 'SUCCESS', newer), check('smoke', 'SKIPPED', newer))).toBe('running');
    runs = [suite(old), suite({ ...newer, status: 'QUEUED' })];
    expect(await checksOf(...cancelled)).toBe('running');
    runs = [suite(old), suite(newer)];
    expect(await checksOf(...cancelled, check('tests', 'SUCCESS', newer)), 'over, without a summary').toBe('failed');
  });

  it.each([['FAILURE', 'failed'], ['CANCELLED', 'failed'], ['TIMED_OUT', 'failed'], ['QUEUED', 'running'], ['IN_PROGRESS', 'running'], ['BRAND_NEW', 'unknown']])('that ended %s reads as %s', async (result, checks) => {
    expect(await checksOf(check('tests', 'FAILURE', old), check('tests', result, newer))).toBe(checks);
    expect(await checksOf(check('tests', 'SUCCESS', old), check('tests', result, newer))).toBe(checks);
  });

  it('does not replace a real failure by skipping the check, also not through a cancelled run', async () => {
    expect(await checksOf(check('tests', 'FAILURE', old), check('tests', 'SKIPPED', newer))).toBe('failed');
    expect(await checksOf(check('tests', 'FAILURE', { number: 13 }), check('tests', 'CANCELLED', old), check('tests', 'SKIPPED', newer))).toBe('failed');
  });

  it('leaves an older run that still works counting', async () => {
    expect(await checksOf(check('tests', 'IN_PROGRESS', old), check('lint', 'FAILURE', old), check('tests', 'SUCCESS', newer), check('lint', 'SUCCESS', newer))).toBe('running');
  });
});

describe('results that are not of the same check both count', () => {
  it.each([
    ['another workflow with the same job name', { ...newer, workflow: ENGINE }],
    ['the same workflow started by another event', { ...newer, event: 'push' }]
  ])('%s', async (_what, run) => {
    runs = [suite(old), suite({ ...run, status: 'IN_PROGRESS' })];
    expect(await checksOf(check('tests', 'FAILURE', old), check('tests', 'SUCCESS', run))).toBe('failed');
  });

  it('another name, or two jobs of one name in a run', async () => {
    expect(await checksOf(check('tests', 'FAILURE', old), check('tests 2', 'SUCCESS', newer))).toBe('failed');
    expect(await checksOf(check('tests', 'FAILURE', newer), check('tests', 'SUCCESS', newer))).toBe('failed');
    expect(await checksOf(check('tests', 'FAILURE', old), check('tests', 'SUCCESS', old), check('tests', 'SUCCESS', newer))).toBe('failed');
  });

  it('a check of an app without a workflow', async () => {
    const outside = (result: string, run: Run) => ({ ...check('scan', result, run), checkSuite: { databaseId: run.number, status: 'COMPLETED', workflowRun: null } }) as unknown as Entry;
    expect(await checksOf(outside('FAILURE', old), outside('SUCCESS', newer))).toBe('failed');
  });
});

describe('reruns', () => {
  const rerun: Run = { ...old, attempt: 2 };
  it('of the older run count when they end after the newer run began', async () => {
    expect(await checksOf(check('tests', 'FAILURE', rerun, [20, 22]), check('tests', 'SUCCESS', newer))).toBe('failed');
    expect(await checksOf(check('tests', 'SUCCESS', rerun, [20, 22]), check('tests', 'FAILURE', newer)), 'an old event run again').toBe('failed');
    runs = [suite(rerun), suite({ ...newer, status: 'IN_PROGRESS' })];
    expect(await checksOf(check('tests', 'FAILURE', rerun, [20, 22]))).toBe('failed');
  });
  it('of either run are replaced by, or replace, what clearly came before', async () => {
    expect(await checksOf(check('tests', 'FAILURE', rerun, [10, 12]), check('tests', 'SUCCESS', newer))).toBe('passed');
    expect(await checksOf(check('tests', 'FAILURE', old), check('tests', 'SUCCESS', { ...newer, attempt: 2 }))).toBe('passed');
  });
});

describe('commit statuses', () => {
  it('count by their newest state', async () => {
    expect(await checksOf(status('deploy', 'FAILURE', 1), status('deploy', 'SUCCESS', 2))).toBe('passed');
    expect(await checksOf(status('deploy', 'SUCCESS', 1), status('deploy', 'ERROR', 2))).toBe('failed');
    expect(await checksOf(status('deploy', 'FAILURE', 1), status('deploy', 'PENDING', 2))).toBe('running');
  });
  it('both count in the same second, by different or unknown accounts, or next to a check of that name', async () => {
    expect(await checksOf(status('deploy', 'FAILURE', 1), status('deploy', 'SUCCESS', 1))).toBe('failed');
    expect(await checksOf(status('deploy', 'FAILURE', 1), status('deploy', 'SUCCESS', 2, 'somebody'))).toBe('failed');
    expect(await checksOf(status('deploy', 'FAILURE', 1, null), status('deploy', 'SUCCESS', 2, null))).toBe('failed');
    expect(await checksOf(status('tests', 'FAILURE', 1), check('tests', 'SUCCESS', newer))).toBe('failed');
  });
});

describe('long and unreadable lists', () => {
  const many = (result: string) => Array.from({ length: 120 }, (_, n) => check(`shard ${n}`, n === 119 ? result : 'SUCCESS', newer));

  it('reads every page, and counts what is on the last one', async () => {
    expect(await checksOf(check('shard 119', 'FAILURE', old), ...many('SUCCESS'))).toBe('passed');
    expect(queries.slice(0, 2).map(({ variables }) => variables.after)).toEqual([null, '100']);
    expect(await checksOf(check('shard 119', 'FAILURE', old), ...many('FAILURE'))).toBe('failed');
  });

  it('does not call a pull request passed from the first page of a list', async () => {
    entries = many('FAILURE');
    expect((await gitPrFacts({ root: 'C:/app', branch: 'fix' }))!.checks).toBe('failed');
  });

  it.each<[string, typeof answer]>([
    ['GitHub does not answer', () => ({ code: 1, stdout: '' })],
    ['the answer is not JSON', () => ({ code: 0, stdout: '{' })],
    ['part of the answer is missing', (page) => ({ code: 0, stdout: JSON.stringify({ ...page, errors: [{ message: 'no access' }] }) })],
    ['the list is shorter than GitHub says', (page) => ({ code: 0, stdout: JSON.stringify(page).replace('"totalCount":2', '"totalCount":3') })],
    ['the next page never comes', (page) => ({ code: 0, stdout: JSON.stringify(page).replace('"hasNextPage":false', '"hasNextPage":true') })],
    ['the order is missing', (page) => ({ code: 0, stdout: JSON.stringify(page).replaceAll('"runNumber"', '"other"') })]
  ])('stays failed when %s', async (_what, reply) => {
    answer = reply;
    expect(await checksOf(check('tests', 'FAILURE', old), check('tests', 'SUCCESS', newer))).toBe('failed');
  });

  it('asks nothing more while no check failed', async () => {
    expect(await checksOf(check('tests', 'SUCCESS', newer))).toBe('passed');
    expect(queries).toEqual([]);
  });
});
