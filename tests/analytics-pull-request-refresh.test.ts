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
const searchResponse = (args: string[], date: number, search: unknown) => {
  const result = success({ data: { search } });
  if (args.includes('--include')) result.stdout = `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\nDate: ${new Date(date).toUTCString()}\r\n\r\n${result.stdout}`;
  return result;
};
const origin = 'me/fork';
const parent = 'other/upstream';
const quarantined = 'owner/unavailable';
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function fixture(folders = [origin, 'Me/Fork', 'local', quarantined]) {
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
  const service = new PullRequestService({ store, log, now, changed, gh, hasGh, resolveOrigin, projectFolders: () => folders });
  return { dir, store, service, gh, now, changed, hasGh, log };
}

it('pages backfill, includes the fork parent once, and only loads recent authored details incrementally', async () => {
  const { store, service, gh, now, changed } = await fixture();
  const queries: Array<{ term?: string; after?: string; ids?: string[] }> = [];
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
    if (query.includes('search(')) {
      if (variables.term.includes(`repo:${quarantined}`)) return error(1);
      const isFork = variables.term.includes(`repo:${origin}`);
      const hasNextPage = isFork && !variables.after && !variables.term.includes('updated:');
      const nodes = [{ id: variables.after ? 'old' : isFork ? 'fork' : 'upstream', createdAt: iso(initial - 3 * 86_400_000) }];
      return searchResponse(args, merged ? initial + 60_000 : initial, { nodes, issueCount: isFork && !merged ? 2 : 1, pageInfo: { hasNextPage, endCursor: 'page2' } });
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
  expect(queries.filter((q) => q.ids).map((q) => q.ids)).toEqual([['fork', 'old'], ['upstream']]);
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
  expect(queries.find((q) => q.term?.includes(`repo:${origin}`))?.term).toContain('updated:>=2026-05-01T11:50:00Z');
  expect(store.pullRequestRecords().map((p) => p.state)).toEqual(['merged', 'open', 'merged']);
  expect(store.pullRequestRecords()[0]?.closedAt).toBe(initial + 30_000);

  // A different gh account must not inherit the previous author's records or cursors.
  gh.mockImplementation(async (_cwd, args, _timeout, input) => {
    if (args.includes('user')) return success({ id: 2, login: 'someone-else' });
    const { query, variables } = JSON.parse(input ?? '{}');
    return query.includes('parent {')
      ? success({ data: { repository: { nameWithOwner: `${variables.owner}/${variables.name}`, parent: null } } })
      : searchResponse(args, initial, { issueCount: 0, nodes: [], pageInfo: { hasNextPage: false } });
  });
  const switchedAt = initial + 10 * 60_000;
  now.mockReturnValue(switchedAt);
  expect((await service.refresh()).state).toBe('ok');
  expect(store.pullRequestRecords()).toEqual([]);
  expect(store.pullRequestCursor(origin)).toBe(initial); // even an empty backfill has a server watermark
  expect(store.pullRequestCursor(parent)).toBeUndefined();
  await store.flush();
});

it('uses the search response Date despite local clock skew, even on empty results', async () => {
  const { store, service, gh, now } = await fixture([origin]);
  now.mockReturnValue(initial + 60 * 60_000);
  let serverTime = initial;
  let empty = false;
  gh.mockImplementation(async (_cwd, args, _timeout, input) => {
    if (args.includes('user')) return success({ id: 1, login: 'me' });
    const { query, variables } = JSON.parse(input ?? '{}');
    if (query.includes('parent {')) return success({ data: { repository: { nameWithOwner: `${variables.owner}/${variables.name}`, parent: null } } });
    const id = 'authored';
    if (query.includes('nodes(ids:')) return success({ data: { nodes: [{
      id, url: `https://github.com/${origin}/pull/1`, number: 1, title: 'One', state: 'OPEN', isDraft: false,
      createdAt: iso(initial - 1000), updatedAt: iso(serverTime - 1000), additions: 1, deletions: 0, commits: { nodes: [] }
    }] } });
    const nodes = empty ? [] : [{ id, createdAt: iso(initial - 1000) }];
    return searchResponse(args, serverTime, { nodes, issueCount: nodes.length, pageInfo: { hasNextPage: false } });
  });
  expect((await service.refresh()).state).toBe('ok');
  expect(store.pullRequestCursor(origin)).toBe(initial);
  empty = true;
  serverTime += 30_000;
  now.mockReturnValue(initial + 2 * 60 * 60_000);
  expect((await service.refresh()).lastRefreshedAt).toBe(now());
  expect(store.pullRequestCursor(origin)).toBe(serverTime);
  await store.flush();
});

it('recovers a PR merged between detail batches of a long refresh', async () => {
  const { store, service, gh } = await fixture([origin]);
  const t = (minutes: number) => initial + minutes * 60_000;
  const prs = Array.from({ length: 21 }, (_, i) => ({ id: `pr${i + 1}`, number: i + 1, createdAt: iso(t(-i - 1)) }));
  const x = prs[0]!;
  const z = prs[20]!;
  let serverTime = t(-1);
  let longRefresh = false;
  let incrementalTerm = '';
  gh.mockImplementation(async (_cwd, args, _timeout, input) => {
    if (args.includes('user')) return success({ id: 1, login: 'me' });
    const { query, variables } = JSON.parse(input ?? '{}');
    if (query.includes('parent {')) return success({ data: { repository: { nameWithOwner: origin, parent: null } } });
    const updatedAt = (id: string) => id === x.id && serverTime >= t(5) ? t(5) : id === z.id && serverTime >= t(8) ? t(8) : t(-1);
    if (query.includes('search(')) {
      const term: string = variables.term;
      if (term.includes('updated:')) incrementalTerm = term;
      const since = /updated:>=(\S+)/.exec(term)?.[1];
      const nodes = since ? prs.filter(({ id }) => updatedAt(id) >= Date.parse(since)) : prs;
      return searchResponse(args, serverTime, { nodes, issueCount: nodes.length, pageInfo: { hasNextPage: false } });
    }
    const ids: string[] = variables.ids;
    if (longRefresh) serverTime = ids.includes(x.id) ? t(1) : t(9);
    return success({ data: { nodes: ids.map((id) => {
      const pr = prs.find((p) => p.id === id)!;
      const merged = id === x.id && serverTime >= t(5);
      return { ...pr, url: `https://github.com/${origin}/pull/${pr.number}`, title: 'PR', state: merged ? 'MERGED' : 'OPEN', isDraft: false,
        updatedAt: iso(updatedAt(id)), mergedAt: merged ? iso(t(5)) : null, additions: 0, deletions: 0, commits: { nodes: [] } };
    }) } });
  });
  expect((await service.refresh()).state).toBe('ok');
  longRefresh = true;
  serverTime = t(0);
  expect((await service.refresh()).state).toBe('ok');
  const record = (number: number) => store.pullRequestRecords().find((pr) => pr.number === number);
  expect(record(x.number)?.state).toBe('open'); // read at t=1; merged at t=5
  expect(record(z.number)?.updatedAt).toBe(t(8)); // read at t=9

  longRefresh = false;
  expect((await service.refresh()).state).toBe('ok');
  expect(record(x.number)).toMatchObject({ state: 'merged', mergedAt: t(5) });
  // A larger overlap alone could mask this particular timeline; pin the start watermark too.
  expect(incrementalTerm).toContain('updated:>=2026-05-01T11:50:00Z');
  await store.flush();
});

it('gates tab-open refresh by successful data age and retries a failure after one minute', async () => {
  const { store, service, gh, now, hasGh } = await fixture();
  gh.mockImplementation(async (_cwd, args, _timeout, input) => {
    if (args.includes('user')) return success({ id: 1, login: 'me' });
    const { query, variables } = JSON.parse(input ?? '{}');
    if (query.includes('parent {')) return success({ data: { repository: { nameWithOwner: `${variables.owner}/${variables.name}`, parent: null } } });
    return searchResponse(args, initial, { nodes: [], issueCount: 0, pageInfo: { hasNextPage: false } });
  });
  expect((await service.refresh()).lastRefreshedAt).toBe(initial);
  const authCalls = () => gh.mock.calls.filter(([, args]) => args.includes('user')).length;
  now.mockReturnValue(initial + 5 * 60_000);
  await service.refresh({ ifStale: true });
  expect(authCalls()).toBe(1);
  now.mockReturnValue(initial + 5 * 60_000 + 1);
  hasGh.mockReturnValue(false);
  expect(await service.refresh({ ifStale: true })).toMatchObject({ state: 'gh-missing', lastRefreshedAt: initial });
  hasGh.mockReturnValue(true);
  now.mockReturnValue(initial + 6 * 60_000);
  expect((await service.refresh({ ifStale: true })).state).toBe('gh-missing');
  expect(authCalls()).toBe(1);
  now.mockReturnValue(initial + 6 * 60_000 + 1);
  expect(await service.refresh({ ifStale: true })).toMatchObject({ state: 'ok', lastRefreshedAt: now() });
  expect(authCalls()).toBe(2);
  await store.flush();
});

it('keeps recently refreshed empty data fresh across a restart', async () => {
  const { dir, store, service, gh, now, log, changed, hasGh } = await fixture([]);
  gh.mockResolvedValue(success({ id: 1, login: 'me' }));
  expect((await service.refresh()).lastRefreshedAt).toBe(initial);
  await store.flush();

  const reloaded = new AnalyticsStore(dir, { log });
  await reloaded.load([]);
  const restarted = new PullRequestService({ store: reloaded, now, log, changed, hasGh, gh, projectFolders: () => [] });
  now.mockReturnValue(initial + 60_000);
  gh.mockClear();
  expect((await restarted.refresh({ ifStale: true })).lastRefreshedAt).toBe(initial);
  expect(gh).not.toHaveBeenCalled();
  await reloaded.flush();
});

it('reports a failed account probe as an error rather than a zero-repo partial refresh', async () => {
  const { store, service, gh, log } = await fixture();
  gh.mockResolvedValue(error(1));
  const status = await service.refresh();
  expect(status).toEqual({ state: 'error', reason: 'Could not refresh GitHub pull requests.', failedRepos: 0, lastRefreshedAt: null, backfillInProgress: false });
  expect(store.summary(30).pullRequests.status).toEqual(status);
  expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('GitHub account check failed'));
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

it('recursively splits capped authored search windows and fetches every PR in small detail batches', async () => {
  const { store, service, gh } = await fixture([origin]);
  const prs = Array.from({ length: 2002 }, (_, i) => ({
    id: `pr${i + 1}`, number: i + 1, createdAt: iso(i < 1000 ? Date.UTC(2010, 3, 1) : initial - (i < 1501 ? 3600_000 : 0))
  })).reverse();
  const duringSplit = { id: 'late', number: 2003, createdAt: iso(initial + 5 * 60_000) };
  const byId = new Map([...prs, duringSplit].map((pr) => [pr.id, pr]));
  let serverTime = initial;
  let searchedWindow = false;
  const updatedAt = (pr: typeof duringSplit) => pr.number === 2002 && searchedWindow ? iso(initial + 25 * 60_000) : pr.createdAt;
  const searches: Array<{ term: string; count: number; offset: number }> = [];
  const detailIds: string[][] = [];
  gh.mockImplementation(async (_cwd, args, _timeout, input) => {
    if (args.includes('user')) return success({ id: 1, login: 'me' });
    const { query, variables } = JSON.parse(input ?? '{}');
    if (query.includes('parent {')) return success({ data: { repository: { nameWithOwner: origin, parent: null } } });
    if (query.includes('search(')) {
      const term: string = variables.term;
      const window = /created:(\S+)\.\.(\S+)/.exec(term);
      const since = /updated:>=(\S+)/.exec(term)?.[1];
      if (window) {
        searchedWindow = true;
        serverTime = initial + 30 * 60_000;
      }
      const indexed = searchedWindow ? [duringSplit, ...prs] : prs;
      const matching = indexed.filter((p) =>
        (!window || (Date.parse(p.createdAt) >= Date.parse(window[1]!) && Date.parse(p.createdAt) <= Date.parse(window[2]!))) &&
        (!since || Date.parse(updatedAt(p)) >= Date.parse(since)));
      const offset = Number(variables.after ?? 0);
      searches.push({ term, count: matching.length, offset });
      const cap = Math.min(1000, matching.length);
      return searchResponse(args, serverTime, {
        issueCount: matching.length, nodes: matching.slice(offset, Math.min(offset + 100, cap)),
        pageInfo: { hasNextPage: offset + 100 < cap, endCursor: String(offset + 100) }
      });
    }
    if (query.includes('nodes(ids:')) {
      const ids: string[] = variables.ids;
      detailIds.push(ids);
      return success({ data: { nodes: ids.map((id) => {
        const pr = byId.get(id)!;
        return { ...pr, url: `https://github.com/${origin}/pull/${pr.number}`, title: 'PR', state: 'OPEN', isDraft: false,
          updatedAt: updatedAt(pr), additions: 0, deletions: 0, commits: { nodes: [] } };
      }) } });
    }
    // The old unfiltered connection never asks the server to restrict results to this author.
    return success({ data: { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } } });
  });
  const status = await service.refresh();
  expect(searches[0]?.term ?? '').toContain(`is:pr repo:${origin} author:me`);
  expect(status.state).toBe('ok');
  expect(searches.filter(({ count }) => count > 1000).length).toBeGreaterThan(1);
  expect(searches.some(({ count, offset }) => count > 1000 && offset !== 0)).toBe(false);
  expect(searches.every(({ term }) => term.includes(`is:pr repo:${origin} author:me`))).toBe(true);
  expect(detailIds.every((batch) => batch.length <= 20)).toBe(true);
  expect(detailIds.flat().sort()).toEqual(prs.map((pr) => pr.id).sort());
  expect(store.pullRequestRecords()).toHaveLength(2002);
  expect(store.pullRequestRecords().some((pr) => pr.number === duringSplit.number)).toBe(false);

  expect((await service.refresh()).state).toBe('ok');
  expect(store.pullRequestRecords().some((pr) => pr.number === duringSplit.number)).toBe(true);
  expect(store.pullRequestRecords()).toHaveLength(2003);
  await store.flush();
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
    .mockImplementationOnce(async (_cwd, args) => searchResponse(args, initial, { issueCount: 0, nodes: [], pageInfo: { hasNextPage: false } }));
  const service = new PullRequestService({ store, projectFolders: () => [nested, project, nonGitHub], log, now, changed, hasGh, gh });
  expect((await service.refresh()).state).toBe('ok');
  expect(gh).toHaveBeenCalledTimes(3);
  expect(store.pullRequestScope('1')).toEqual({ 'me/fork': ['me/fork'] });
  await store.flush();
});
