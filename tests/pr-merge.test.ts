import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mergePullRequest, previewMerge } from '../src/main/git/pr-merge';
import * as runtime from '../src/main/runtime';
import { agentChannels } from '../src/shared/agent-manifest';

const url = 'https://github.com/other/repo/pull/17';
const head = 'a'.repeat(40);
const pr = {
  id: 'PR_exact', url, state: 'OPEN', isDraft: false, isMergeQueueEnabled: false, headRefOid: head,
  headRefName: 'topic', baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
  squashTitle: 'Custom title (#17)', squashBody: 'From GitHub', mergeTitle: 'Merge PR #17', mergeBody: null
};
const repository = { viewerPermission: 'WRITE', squashMergeAllowed: true, mergeCommitAllowed: true, pullRequest: pr };
const request = { url, head, base: 'main', method: 'SQUASH' as const, title: 'Reviewed', body: 'Text\n--admin & %PATH%' };
const reply = (data: unknown) => ({ code: 0, stdout: JSON.stringify({ data }), stderr: '' });
const capture = () => vi.mocked(runtime.runCapture);

beforeEach(() => {
  vi.spyOn(runtime, 'which').mockReturnValue('fake-gh');
  vi.spyOn(runtime, 'runCapture').mockResolvedValue(reply({ repository }));
});
afterEach(() => vi.restoreAllMocks());

it('uses GitHub defaults for allowed methods only and never exposes merge channels to agents', async () => {
  expect(agentChannels()).not.toContain('git:mergeCard');
  expect(agentChannels()).not.toContain('git:mergePreview');
  expect(agentChannels()).not.toContain('git:mergePullRequest');
  capture().mockResolvedValueOnce(reply({ repository: { ...repository, squashMergeAllowed: false } }));
  expect(await previewMerge(url)).toEqual({ branch: 'topic', base: 'main', head, drafts: { MERGE: { title: 'Merge PR #17', body: '' } } });
  const [bin, args, opts] = capture().mock.calls[0]!;
  expect(bin).toBe('fake-gh');
  expect(args).toEqual(['api', 'graphql', '--hostname', 'github.com', '--input', '-']);
  expect(opts?.cwd).toBeUndefined();
  expect(JSON.parse(String(opts?.input)).variables).toEqual({ owner: 'other', repo: 'repo', number: 17 });
});

it('asks whether the merge is still wanted after its own last look, and sends nothing if it is not', async () => {
  const order: string[] = [];
  capture().mockImplementation(async (_bin, _args, options) => {
    const mutation = String(options?.input).includes('mutation');
    order.push(mutation ? 'merge' : 'look');
    return reply(mutation ? { mergePullRequest: { pullRequest: { id: pr.id, merged: true } } } : { repository });
  });
  const unchanged = { ...request, title: pr.squashTitle, body: pr.squashBody };
  const still = (answer: boolean) => () => { order.push('asked'); return answer; };
  expect(await mergePullRequest(unchanged, true, still(false))).toMatchObject({ ok: false });
  expect(order).toEqual(['look', 'asked']);
  order.length = 0;
  expect(await mergePullRequest(unchanged, true, still(true))).toEqual({ ok: true, url });
  expect(order).toEqual(['look', 'asked', 'merge']);
});

it('signals merge hooks to the card without changing the editable dialog warning', async () => {
  capture().mockResolvedValueOnce(reply({ repository: { ...repository, pullRequest: { ...pr, mergeStateStatus: 'HAS_HOOKS' } } }));
  const preview = await previewMerge(url);
  expect(preview).toMatchObject({ hasHooks: true });
  expect(preview).not.toHaveProperty('warning');
});

it.each([
  { method: 'SQUASH' as const, title: pr.squashTitle, body: pr.squashBody, changes: [{ squashTitle: 'Changed' }, { squashBody: 'Changed' }] },
  { method: 'MERGE' as const, title: pr.mergeTitle, body: pr.mergeBody ?? '', changes: [{ mergeTitle: 'Changed' }, { mergeBody: 'Changed' }] }
])('rejects inline $method confirmation if the draft or check status changed before the click', async ({ method, title, body, changes }) => {
  const original = { ...request, method, title, body };
  for (const change of [...changes, { mergeStateStatus: 'UNSTABLE' }, { mergeStateStatus: 'HAS_HOOKS' }]) {
    capture().mockResolvedValueOnce(reply({ repository: { ...repository, pullRequest: { ...pr, ...change } } }));
    expect((await mergePullRequest(original, true)).ok).toBe(false);
  }
  expect(capture()).toHaveBeenCalledTimes(4);
});

it.each([
  { method: 'SQUASH' as const, title: pr.squashTitle, body: pr.squashBody },
  { method: 'MERGE' as const, title: pr.mergeTitle, body: pr.mergeBody ?? '' }
])('submits an unchanged inline $method draft with the reviewed SHA', async ({ method, title, body }) => {
  capture().mockResolvedValueOnce(reply({ repository })).mockResolvedValueOnce(reply({ mergePullRequest: { pullRequest: { id: pr.id, merged: true } } }));
  expect(await mergePullRequest({ url, head, base: 'main', method, title, body }, true)).toEqual({ ok: true, url });
  expect(JSON.parse(String(capture().mock.calls[1]![2]?.input)).variables.input).toMatchObject({
    pullRequestId: pr.id, mergeMethod: method, expectedHeadOid: head, commitHeadline: title, commitBody: body
  });
});

it('refuses an inline merge commit when GitHub disables merge commits', async () => {
  capture().mockResolvedValueOnce(reply({ repository: { ...repository, mergeCommitAllowed: false } }));
  expect((await mergePullRequest({ url, head, base: 'main', method: 'MERGE', title: pr.mergeTitle, body: '' }, true)).ok).toBe(false);
});

it('warns for unstable checks and refuses read-only accounts or unavailable methods', async () => {
  capture().mockResolvedValueOnce(reply({ repository: { ...repository, pullRequest: { ...pr, mergeStateStatus: 'UNSTABLE' } } }));
  expect(await previewMerge(url)).toMatchObject({ warning: expect.stringContaining('Not all checks'), drafts: { SQUASH: { title: pr.squashTitle } } });
  for (const settings of [{ viewerPermission: 'READ' }, { squashMergeAllowed: false, mergeCommitAllowed: false }, { squashMergeAllowed: false }]) {
    capture().mockResolvedValueOnce(reply({ repository: { ...repository, ...settings } }));
    expect((await mergePullRequest(request)).ok).toBe(false);
  }
  expect(capture()).toHaveBeenCalledTimes(4);
});

it('binds the mutation to the freshly resolved PR and reviewed SHA, with user text only on stdin', async () => {
  capture().mockResolvedValueOnce(reply({ repository })).mockResolvedValueOnce(reply({ mergePullRequest: { pullRequest: { id: pr.id, merged: true } } }));
  expect(await mergePullRequest(request)).toEqual({ ok: true, url });
  const [, args, opts] = capture().mock.calls[1]!;
  expect(args).toEqual(['api', 'graphql', '--hostname', 'github.com', '--input', '-']);
  expect(JSON.parse(String(opts?.input)).variables.input).toEqual({
    pullRequestId: 'PR_exact', mergeMethod: 'SQUASH', expectedHeadOid: head, commitHeadline: 'Reviewed', commitBody: request.body
  });
});

it.each([
  { headRefOid: 'b'.repeat(40) }, { baseRefName: 'release' }, { url: 'https://github.com/another/repo/pull/17' },
  { state: 'CLOSED' }, { state: 'MERGED' }, { isDraft: true }, { isMergeQueueEnabled: true }, { mergeable: 'CONFLICTING' },
  { mergeStateStatus: 'DIRTY' }, { mergeStateStatus: 'UNKNOWN' }, { mergeStateStatus: 'BLOCKED' }, { mergeStateStatus: 'BEHIND' }
])('does not submit a mutation when PR state changes: %j', async (change) => {
  capture().mockResolvedValueOnce(reply({ repository: { ...repository, pullRequest: { ...pr, ...change } } }));
  expect((await mergePullRequest(request)).ok).toBe(false);
  expect(capture()).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(capture().mock.calls[0]![2]?.input)).query).toMatch(/^query /);
});

it('rejects invalid hosts before invoking gh and requires GitHub to confirm a merge', async () => {
  expect((await mergePullRequest({ ...request, url: 'https://example.com/other/repo/pull/17' })).ok).toBe(false);
  expect(capture()).not.toHaveBeenCalled();
  capture().mockResolvedValueOnce(reply({ repository })).mockResolvedValueOnce(reply({ mergePullRequest: { pullRequest: { id: pr.id, merged: false } } }));
  expect((await mergePullRequest(request)).ok).toBe(false);
  expect(capture()).toHaveBeenCalledTimes(2);
});
