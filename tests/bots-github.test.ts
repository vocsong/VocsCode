/** What a bot learns about a pull request from the GitHub CLI: every place somebody can write on one (B-10, B-13). */
import { beforeEach, expect, it, vi } from 'vitest';

const { runCapture } = vi.hoisted(() => ({ runCapture: vi.fn() }));
vi.mock('../src/main/runtime', () => ({ which: (name: string) => name, runCapture }));

import { gitPrFacts } from '../src/main/git';

const url = 'https://github.com/acme/desktop/pull/7';
const head = 'a'.repeat(40);
/** As `gh pr view --json` prints it. */
const view = (over: object = {}) => ({
  number: 7, url, state: 'OPEN', isDraft: false, headRefOid: head, headRefName: 'vocscode/fix', baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'CHANGES_REQUESTED',
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  comments: [{ id: 'IC_1', author: { login: 'mika' }, authorAssociation: 'MEMBER', body: 'Nice, one question.', createdAt: '2026-12-26T10:00:00Z', url: `${url}#issuecomment-11` }],
  reviews: [
    { id: 'PRR_1', author: { login: 'mika' }, authorAssociation: 'MEMBER', body: 'Please handle the narrow layout.', submittedAt: '2026-12-26T10:05:00Z', state: 'CHANGES_REQUESTED' },
    { id: 'PRR_2', author: { login: 'review-bot' }, authorAssociation: 'NONE', body: '', submittedAt: '2026-12-26T10:06:00Z', state: 'COMMENTED' }
  ],
  ...over
});
/** As the REST API answers for comments on lines, newest first. */
const lines = [
  { id: 902, user: { login: 'review-bot', type: 'Bot' }, body: 'This file moved.', path: 'src/old.ts', line: null, created_at: '2026-12-26T10:06:30Z' },
  { id: 901, user: { login: 'review-bot', type: 'Bot' }, body: 'This can be null here.', path: 'src/sidebar.ts', line: 12, created_at: '2026-12-26T10:01:00Z' }
];
let answers: { view: unknown; lines: { code: number; stdout: string } };

beforeEach(() => {
  answers = { view: view(), lines: { code: 0, stdout: JSON.stringify(lines) } };
  runCapture.mockReset().mockImplementation(async (_bin: string, args: string[]) => ({ stderr: '', ...(args[0] === 'api' ? answers.lines : { code: 0, stdout: JSON.stringify(args[1] === 'list' ? [answers.view] : answers.view) }) }));
});

it('reads the conversation, reviews and comments on lines, oldest first, each under its own id', async () => {
  const facts = await gitPrFacts({ url });
  expect(facts).not.toHaveProperty('incomplete');
  expect(facts).toMatchObject({ url, number: 7, state: 'open', head, base: 'main', branch: 'vocscode/fix', checks: 'passed', conflicts: false, decision: 'CHANGES_REQUESTED' });
  expect(facts!.comments.map(({ id, author, where, body }) => [id, author, where, body])).toEqual([
    ['issuecomment-11', 'mika', undefined, 'Nice, one question.'],
    ['line-901', 'review-bot', 'src/sidebar.ts:12', 'This can be null here.'],
    ['PRR_1', 'mika', undefined, 'Please handle the narrow layout.'],
    // The empty review around them says nothing of its own.
    ['line-902', 'review-bot', 'src/old.ts', 'This file moved.']
  ]);
  expect(runCapture.mock.calls.find(([, args]) => args[0] === 'api')![1]).toContain('repos/acme/desktop/pulls/7/comments');
  expect(await gitPrFacts({ root: 'C:/app', branch: 'vocscode/fix' })).toEqual(facts);
});

it('reads past the first hundred reviews, and says so when there may be more comments on lines than it got', async () => {
  const review = (n: number) => ({ id: `PRR_${n}`, author: { login: 'mika' }, authorAssociation: 'MEMBER', body: `Review ${n}`, submittedAt: '2026-12-26T10:05:00Z', state: 'COMMENTED' });
  const all = Array.from({ length: 117 }, (_, n) => review(n));
  // A list of pull requests only comes with the first page of each.
  runCapture.mockImplementation(async (_bin: string, args: string[]) => ({
    stderr: '', ...(args[0] === 'api' ? answers.lines : { code: 0, stdout: JSON.stringify(args[1] === 'list' ? [view({ reviews: all.slice(0, 100) })] : view({ reviews: all })) })
  }));
  const facts = await gitPrFacts({ root: 'C:/app', branch: 'vocscode/fix' });
  expect(facts!.comments.filter(({ id }) => id.startsWith('PRR_'))).toHaveLength(117);
  expect(facts).not.toHaveProperty('incomplete');
  answers.lines.stdout = JSON.stringify(Array.from({ length: 100 }, (_, n) => ({ ...lines[1], id: n })));
  expect((await gitPrFacts({ url }))!.incomplete).toBe(true);
});

it('says when the comments on lines could not be read, and asks for none once it is merged', async () => {
  answers.lines = { code: 1, stdout: '{"message":"Not Found"}' };
  const facts = await gitPrFacts({ url });
  expect(facts!.comments.map(({ id }) => id)).toEqual(['issuecomment-11', 'PRR_1']);
  expect(facts!.incomplete, 'and says so').toBe(true);
  answers.view = view({ state: 'MERGED' });
  runCapture.mockClear();
  expect(await gitPrFacts({ url })).toMatchObject({ state: 'merged' });
  expect(runCapture).toHaveBeenCalledTimes(1);
});
