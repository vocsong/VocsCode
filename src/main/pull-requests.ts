import { gh, ghBin, git, gitRoot } from './git/exec';
import type { AnalyticsStore } from './analytics';
import type { PullRequestRecord, PullRequestRefreshStatus } from '../shared/analytics/pull-requests';

const STALE_MS = 5 * 60_000;
const RETRY_MS = 60_000;
// Allow GitHub's search index time to catch up. Re-fetching is safe (upsert by URL).
const OVERLAP_MS = 10 * 60_000;
const DETAIL_BATCH = 20;
const SEARCH_PAGE_SIZE = 100;
const SEARCH_CAP = 1000;
const SLUG = /^[\w.-]+\/[\w.-]+$/;

const REPO_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { nameWithOwner parent { nameWithOwner } }
}`;

const SEARCH_QUERY = `query($term: String!, $after: String) {
  search(query: $term, type: ISSUE, first: ${SEARCH_PAGE_SIZE}, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { id createdAt } }
  }
}`;

// Use GitHub's aggregate for the final head commit (no truncation to the first N check contexts).
const DETAILS_QUERY = `query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id url number title state isDraft createdAt updatedAt mergedAt closedAt additions deletions reviewDecision
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
}`;

interface RepoDetails {
  nameWithOwner: string;
  parent: { nameWithOwner: string } | null;
}

interface SearchPage {
  issueCount: number;
  nodes: Array<{ id: string; createdAt: string }>;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

interface PullRequestDetails {
  id: string;
  url: string;
  number: number;
  title: string;
  state: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  additions: number;
  deletions: number;
  reviewDecision: string | null;
  commits: { nodes: Array<{ commit: { statusCheckRollup: { state: string } | null } }> };
}

interface Deps {
  store: AnalyticsStore;
  projectFolders: () => string[];
  changed: () => void;
  log: (level: 'warn', message: string) => void;
  gh?: typeof gh;
  hasGh?: () => boolean;
  resolveOrigin?: (folder: string) => Promise<string | undefined>;
  now?: () => number;
}

/** Parse only github.com remotes (including the SSH URL and scp forms). */
function githubOrigin(remote: string): string | undefined {
  return /^(?:(?:https?|ssh|git):\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote)?.[1];
}

async function resolveOrigin(folder: string): Promise<string | undefined> {
  const root = await gitRoot(folder);
  if (!root) return undefined;
  const origin = await git(root, ['remote', 'get-url', 'origin']);
  return origin.code === 0 && !origin.truncated ? githubOrigin(origin.stdout.trim()) : undefined;
}

function timestamp(value: string): number {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) throw new Error('Invalid GitHub PR timestamp');
  return ts;
}

function graphqlData<T>(stdout: string): T {
  const body = JSON.parse(stdout) as { data?: T; errors?: unknown[] };
  if (!body.data || body.errors?.length) throw new Error('Incomplete GitHub API response');
  return body.data;
}

function searchDate(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

type CreatedWindow = readonly [first: number, last: number];

function recordOf(repo: string, pr: PullRequestDetails): PullRequestRecord {
  if (pr.state !== 'OPEN' && pr.state !== 'MERGED' && pr.state !== 'CLOSED') throw new Error('Unknown GitHub PR state');
  const state = pr.state === 'OPEN' ? 'open' : pr.state === 'MERGED' ? 'merged' : 'closed';
  const review = pr.reviewDecision;
  const reviewDecision = review === 'APPROVED' ? 'approved' : review === 'CHANGES_REQUESTED' ? 'changes_requested' : review === 'REVIEW_REQUIRED' ? 'review_required' : 'none';
  const rollup = pr.commits.nodes[0]?.commit.statusCheckRollup;
  // Like githubPrChecks: distinguish absent, failed, pending, and successful checks.
  const checks = !rollup ? 'none' : rollup.state === 'SUCCESS' ? 'passed'
    : rollup.state === 'ERROR' || rollup.state === 'FAILURE' ? 'failed' : 'running';
  return {
    repo, url: pr.url, number: pr.number, title: pr.title, state, isDraft: pr.isDraft,
    createdAt: timestamp(pr.createdAt), updatedAt: timestamp(pr.updatedAt),
    ...(pr.mergedAt ? { mergedAt: timestamp(pr.mergedAt) } : {}),
    ...(pr.closedAt ? { closedAt: timestamp(pr.closedAt) } : {}),
    additions: pr.additions, deletions: pr.deletions, reviewDecision, checks
  };
}

export class PullRequestService {
  private running?: Promise<PullRequestRefreshStatus>;
  private lastFailureAt?: number;
  private readonly runGh: typeof gh;
  private readonly now: () => number;

  constructor(private readonly deps: Deps) {
    this.runGh = deps.gh ?? gh;
    this.now = deps.now ?? Date.now;
  }

  refresh({ ifStale = false }: { ifStale?: boolean } = {}): Promise<PullRequestRefreshStatus> {
    if (this.running) return this.running;
    const now = this.now();
    const status = this.deps.store.pullRequestStatus();
    const age = status.lastRefreshedAt === null ? Infinity : now - status.lastRefreshedAt;
    const sinceFailure = this.lastFailureAt === undefined ? Infinity : now - this.lastFailureAt;
    if (ifStale && ((age >= 0 && age <= STALE_MS) || (sinceFailure >= 0 && sinceFailure < RETRY_MS))) {
      return Promise.resolve(status);
    }
    this.running = this.run().then((result) => {
      this.lastFailureAt = result.state === 'ok' ? undefined : this.now();
      return result;
    }).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private publish(state: PullRequestRefreshStatus['state'], failedRepos = 0, backfillInProgress = false, lastRefreshedAt = this.deps.store.pullRequestStatus().lastRefreshedAt, reason?: string): PullRequestRefreshStatus {
    const status = { state, failedRepos, backfillInProgress, lastRefreshedAt, ...(reason ? { reason } : {}) };
    this.deps.store.setPullRequestStatus(status);
    this.deps.changed();
    return status;
  }

  private async graphqlOutput(query: string, variables: Record<string, unknown>, includeHeaders = false): Promise<string> {
    const args = ['api', '--hostname', 'github.com', 'graphql', '--input', '-'];
    if (includeHeaders) args.push('--include');
    const result = await this.runGh(undefined, args, 30_000, JSON.stringify({ query, variables }));
    if (result.code !== 0 || result.truncated) throw new Error('GitHub API request failed');
    return result.stdout;
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    return graphqlData<T>(await this.graphqlOutput(query, variables));
  }

  private async run(): Promise<PullRequestRefreshStatus> {
    try {
      if (!(this.deps.hasGh ?? ghBin)()) return this.publish('gh-missing');
      const auth = await this.runGh(undefined, ['api', '--hostname', 'github.com', 'user'], 15_000);
      if (auth.code === 4 || /HTTP 401|gh auth login/i.test(auth.stderr)) return this.publish('signed-out');
      if (auth.code !== 0 || auth.truncated) throw new Error('GitHub account check failed');
      const { id, login } = JSON.parse(auth.stdout) as { id?: number; login?: string };
      if (typeof id !== 'number' || typeof login !== 'string' || !/^[\w-]+$/.test(login)) throw new Error('GitHub account response is incomplete');
      return await this.refreshRepos(String(id), login);
    } catch (e) {
      this.deps.log('warn', `pull request refresh failed: ${String(e)}`);
      return this.publish('error', 0, false, undefined, 'Could not refresh GitHub pull requests.');
    }
  }

  private async refreshRepos(accountId: string, login: string): Promise<PullRequestRefreshStatus> {
    const { store } = this.deps;
    const origins = new Set<string>();
    for (const folder of new Set(this.deps.projectFolders())) {
      const slug = await (this.deps.resolveOrigin ?? resolveOrigin)(folder);
      if (slug && SLUG.test(slug)) origins.add(slug.toLowerCase());
    }

    const previous = store.pullRequestScope(accountId);
    const reposByOrigin: Record<string, string[]> = {};
    const repos = new Map<string, string>();
    const failed = new Set<string>();
    for (const origin of origins) {
      try {
        const [owner, name] = origin.split('/');
        const { repository } = await this.graphql<{ repository: RepoDetails }>(REPO_QUERY, { owner, name });
        const names = [repository.nameWithOwner, ...(repository.parent ? [repository.parent.nameWithOwner] : [])];
        if (names.some((slug) => !SLUG.test(slug))) throw new Error('Invalid GitHub repo name');
        reposByOrigin[origin] = names.map((slug) => slug.toLowerCase());
        for (const slug of names) repos.set(slug.toLowerCase(), slug);
      } catch (e) {
        failed.add(origin);
        reposByOrigin[origin] = previous[origin] ?? [origin];
        this.deps.log('warn', `PR analytics could not resolve ${origin}: ${String(e)}`);
      }
    }
    store.setPullRequestScope(accountId, reposByOrigin);
    const backfill = [...repos.keys()].some((repo) => store.pullRequestCursor(repo) === undefined);
    this.publish(failed.size ? 'partial' : 'ok', failed.size, backfill);

    let refreshed = repos.size === 0 && failed.size === 0;
    for (const [key, repo] of repos) {
      try {
        const { records, highWater } = await this.fetchRepo(repo, login, store.pullRequestCursor(key));
        store.upsertPullRequests(key, records, highWater);
        refreshed = true;
      } catch (e) {
        failed.add(key);
        this.deps.log('warn', `PR analytics could not refresh ${repo}: ${String(e)}`);
      }
    }
    return this.publish(failed.size ? 'partial' : 'ok', failed.size, false,
      refreshed ? this.now() : store.pullRequestStatus().lastRefreshedAt);
  }

  private async fetchRepo(repo: string, login: string, cursor: number | null | undefined): Promise<{ records: PullRequestRecord[]; highWater: number }> {
    const since = cursor === null || cursor === undefined ? '' : ` updated:>=${searchDate(Math.floor((cursor - OVERLAP_MS) / 1000))}`;
    const term = `is:pr repo:${repo} author:${login}${since} sort:created-desc`;
    // Use the first search's HTTP Date, not anything observed during paging or detail fetching.
    // In a split backfill this is also early enough to catch PRs created after the window was bounded.
    const output = await this.graphqlOutput(SEARCH_QUERY, { term, after: null }, true);
    const separator = /\r?\n\r?\n/.exec(output);
    const date = separator && /^date:[ \t]*([^\r\n]+)\r?$/im.exec(output.slice(0, separator.index))?.[1];
    if (!separator || !date) throw new Error('Missing GitHub PR search response Date');
    const highWater = timestamp(date);
    const { search } = graphqlData<{ search: SearchPage }>(output.slice(separator.index + separator[0].length));
    const ids = new Set<string>();
    await this.searchIds(term, ids, { firstPage: search });
    const records: PullRequestRecord[] = [];
    const found = [...ids];
    for (let i = 0; i < found.length; i += DETAIL_BATCH) {
      const batch = found.slice(i, i + DETAIL_BATCH);
      const details = await this.graphql<{ nodes: PullRequestDetails[] }>(DETAILS_QUERY, { ids: batch });
      if (details.nodes.length !== batch.length || details.nodes.some((pr, j) => pr?.id !== batch[j])) {
        throw new Error('Incomplete GitHub PR details');
      }
      records.push(...details.nodes.map((pr) => recordOf(repo, pr)));
    }
    return { records, highWater };
  }

  private async searchIds(base: string, ids: Set<string>, { window, firstPage }: { window?: CreatedWindow; firstPage?: SearchPage } = {}): Promise<void> {
    const term = window ? `${base} created:${searchDate(window[0])}..${searchDate(window[1])}` : base;
    let after: string | null = null;
    let newestCreatedAt: string | undefined;
    for (let page = 0; page < SEARCH_CAP / SEARCH_PAGE_SIZE; page++) {
      const search: SearchPage = page === 0 && firstPage ? firstPage : (await this.graphql<{ search: SearchPage }>(SEARCH_QUERY, { term, after })).search;
      if (!Number.isSafeInteger(search.issueCount) || search.issueCount < 0) throw new Error('Invalid GitHub PR search count');
      if (page === 0) newestCreatedAt = search.nodes[0]?.createdAt;
      if (search.issueCount > SEARCH_CAP) {
        // The first result is the newest created PR, so no client clock is needed to bound history.
        const [first, last] = window ?? [0, Math.floor(timestamp(newestCreatedAt ?? '') / 1000)];
        if (first >= last) throw new Error('GitHub PR search exceeds its cap in a single second');
        const mid = Math.floor((first + last) / 2);
        await this.searchIds(base, ids, { window: [first, mid] });
        await this.searchIds(base, ids, { window: [mid + 1, last] });
        return;
      }
      for (const pr of search.nodes) {
        if (!pr?.id) throw new Error('Incomplete GitHub PR search results');
        ids.add(pr.id);
      }
      if (!search.pageInfo.hasNextPage) return;
      const next = search.pageInfo.endCursor;
      if (!next || next === after) throw new Error('GitHub PR pagination did not advance');
      after = next;
    }
    throw new Error('GitHub PR search exceeded its pagination limit');
  }
}
