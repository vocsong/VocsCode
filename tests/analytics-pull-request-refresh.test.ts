import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AnalyticsStore } from '../src/main/analytics';
import { git } from '../src/main/git/exec';
import { PullRequestService } from '../src/main/pull-requests';

const initial = Date.UTC(2026, 4, 1, 12);
const iso = (ts: number) => new Date(ts).toISOString();
const success = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body), stderr: '' });
const error = (code: number) => ({ code, stdout: '', stderr: 'fixture failure' });
const origin = 'me/fork';
const parent = 'other/upstream';
const quarantined = 'owner/unavailable';
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pr-refresh-'));
  dirs.push(dir);
  const log = vi.fn();
  const store = new AnalyticsStore(dir, { log });
  await store.load([]);
  const now = vi.fn(() => initial);
  const changed = vi.fn();
  const hasGh = vi.fn(() => true);
  const resolveOrigin = vi.fn(async (folder: string) => folder === 'local' ? undefined : folder.toLowerCase());
  const gh = vi.fn<(cwd: string | undefined, args: string[], timeout?: number, input?: string) => Promise<ReturnType<typeof success>>>().mockResolvedValue(error(1));
  const service = new PullRequestService({ store, log, now, changed, gh, hasGh, resolveOrigin, projectFolders: () => [origin, 'Me/Fork', 'local', quarantined] });
  return { dir, store, service, gh, now, changed, hasGh, log };
}

it('pages backfill, includes the fork parent once, and only loads recent authored details incrementally', async () => {
  const { store, service, gh, now, changed } = await fixture();
  const queries: Array<{ owner?: string; name?: string; after?: string; ids?: string[] }> = [];
  let merged = false;
  gh.mockImplementation(async (_cwd, args, _timeout, input) => {
    if (args.includes('user')) return success({ id: 1, login: 'me' });
    const { query, variables } = JSON.parse(input ?? '{}');
    if (query.includes('parent {')) {
      const repository = variables.name === 'fork'
        ? { nameWithOwner: origin, parent: { nameWithOwner: parent } }
        : { nameWithOwner: quarantined, parent: null };
      return success({ data: { repository } });
    }
    queries.push(variables);
    if (query.includes('pullRequests(')) {
      if (variables.name === 'unavailable') return error(1);
      const mine = { id: variables.name, author: { login: 'me' }, updatedAt: iso(merged ? initial + 30_000 : initial - 86_400_000) };
      const old = { id: 'old', author: { login: 'me' }, updatedAt: iso(initial - 2 * 86_400_000) };
      const nodes = variables.after ? [old] : [mine, { ...mine, id: 'stranger', author: { login: 'other' } }, ...(merged ? [old] : [])];
      return success({ data: { repository: { pullRequests: { nodes, pageInfo: { hasNextPage: variables.name === 'fork' && !variables.after, endCursor: 'page2' } } } } });
    }
    expect(store.pullRequestStatus().backfillInProgress).toBe(true); // unavailable repo never completed backfill
    return success({ data: { nodes: variables.ids.map((id: string) => {
      const repo = id === 'upstream' ? parent : origin;
      const number = id === 'old' ? 2 : 1;
      return {
        id, url: `https://github.com/${repo}/pull/${number}`, number, title: 'PR', state: merged ? 'MERGED' : 'OPEN', isDraft: !merged,
        createdAt: iso(initial - 3 * 86_400_000), updatedAt: iso(merged ? initial + 30_000 : initial - 86_400_000),
        mergedAt: merged ? iso(initial + 30_000) : null, closedAt: merged ? iso(initial + 30_000) : null,
        additions: 2, deletions: 1, reviewDecision: 'APPROVED', body: 'not an analytics field',
        commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }
      };
    }) } });
  });
  expect(await service.refresh()).toEqual({ state: 'partial', failedRepos: 1, lastRefreshedAt: initial, backfillInProgress: false });
  expect(queries.filter((q) => q.ids).map((q) => q.ids)).toEqual([['fork'], ['old'], ['upstream']]);
  expect(queries.find((q) => q.after)?.after).toBe('page2');
  expect(store.pullRequestCursor(quarantined)).toBeUndefined();
  expect(store.pullRequestRecords().map((p) => [p.repo, p.number])).toEqual([[origin, 1], [origin, 2], [parent, 1]]);
  expect(store.pullRequestRecords()[0]).not.toHaveProperty('body');
  expect(store.pullRequestRecords()[0]?.checks).toBe('passed');
  expect(changed).toHaveBeenCalled();
  expect(gh.mock.calls.filter(([, , , input]) => input?.includes('parent {'))).toHaveLength(2);

  const calls = gh.mock.calls.length;
  now.mockReturnValue(initial + 4 * 60_000);
  await service.refresh({ ifStale: true });
  expect(gh.mock.calls).toHaveLength(calls);
  now.mockReturnValue(initial + 5 * 60_000 + 1);
  queries.length = 0;
  merged = true;
  await service.refresh({ ifStale: true });
  expect(queries.filter((q) => q.ids).map((q) => q.ids)).toEqual([['fork'], ['upstream']]);
  expect(queries.some((q) => q.after)).toBe(false);
  expect(store.pullRequestRecords().map((p) => p.state)).toEqual(['merged', 'open', 'merged']);
  expect(store.pullRequestRecords()[0]?.closedAt).toBe(initial + 30_000);

  // A different gh account must not inherit the previous author's records or cursors.
  gh.mockImplementation(async (_cwd, args, _timeout, input) => {
    if (args.includes('user')) return success({ id: 2, login: 'someone-else' });
    const { query, variables } = JSON.parse(input ?? '{}');
    const repository = query.includes('parent {')
      ? { nameWithOwner: `${variables.owner}/${variables.name}`, parent: null }
      : { pullRequests: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
    return success({ data: { repository } });
  });
  const switchedAt = initial + 10 * 60_000;
  now.mockReturnValue(switchedAt);
  expect((await service.refresh()).state).toBe('ok');
  expect(store.pullRequestRecords()).toEqual([]);
  expect(store.pullRequestCursor(origin)).toBe(switchedAt);
  expect(store.pullRequestCursor(parent)).toBeUndefined();
  await store.flush();
});

it('reports missing gh and signed out, and shares one refresh among concurrent callers', async () => {
  const { service, gh, hasGh } = await fixture();
  hasGh.mockReturnValue(false);
  expect((await service.refresh()).state).toBe('gh-missing');
  expect(gh).not.toHaveBeenCalled();
  hasGh.mockReturnValue(true);
  const auth = Promise.withResolvers<ReturnType<typeof success>>();
  gh.mockReturnValue(auth.promise);
  const first = service.refresh();
  const second = service.refresh({ ifStale: true });
  expect(second).toBe(first);
  auth.resolve(error(4));
  expect((await second).state).toBe('signed-out');
  expect(gh).toHaveBeenCalledTimes(1);
});

it('resolves nested project folders to GitHub origins and ignores other Git hosts', async () => {
  const { dir, store, gh, log, changed, hasGh, now } = await fixture();
  const project = path.join(dir, 'project');
  const nested = path.join(project, 'nested');
  const nonGitHub = path.join(dir, 'non-github');
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(nonGitHub);
  for (const [root, url] of [[project, 'git@github.com:Me/Fork.git'], [nonGitHub, 'https://notgithub.com/Me/Fork.git']]) {
    expect((await git(root, ['init'])).code).toBe(0);
    expect((await git(root, ['remote', 'add', 'origin', url])).code).toBe(0);
  }
  gh.mockResolvedValueOnce(success({ id: 1, login: 'me' }))
    .mockResolvedValueOnce(success({ data: { repository: { nameWithOwner: 'Me/Fork', parent: null } } }))
    .mockResolvedValueOnce(success({ data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } }));
  const service = new PullRequestService({ store, projectFolders: () => [nested, project, nonGitHub], log, now, changed, hasGh, gh });
  expect((await service.refresh()).state).toBe('ok');
  expect(gh).toHaveBeenCalledTimes(3);
  expect(store.pullRequestScope('1')).toEqual({ 'me/fork': ['me/fork'] });
  await store.flush();
});
