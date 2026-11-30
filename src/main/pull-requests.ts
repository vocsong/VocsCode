import { gh, ghBin, git, gitRoot } from './git/exec';
import type { AnalyticsStore } from './analytics';
import type { PullRequestRecord, PullRequestRefreshStatus } from '../shared/analytics/pull-requests';

const STALE_MS = 5 * 60_000;
const OVERLAP_MS = 2 * 60_000;
const DETAIL_BATCH = 20;
const SLUG = /^[\w.-]+\/[\w.-]+$/;

const REPO_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { nameWithOwner parent { nameWithOwner } }
}`;

// Search caps results at 1,000. Walk the unfiltered connection instead, with a cheap page of
// identities, and only read authored PR details. An incremental walk stops at the cursor boundary.
const PAGE_QUERY = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { id updatedAt author { login } }
    }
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

interface Page {
  nodes: Array<{ id: string; updatedAt: string; author: { login: string } | null }>;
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
  private lastAttemptAt?: number;
  private readonly runGh: typeof gh;
  private readonly now: () => number;

  constructor(private readonly deps: Deps) {
    this.runGh = deps.gh ?? gh;
    this.now = deps.now ?? Date.now;
  }

  refresh({ ifStale = false }: { ifStale?: boolean } = {}): Promise<PullRequestRefreshStatus> {
    if (this.running) return this.running;
    const now = this.now();
    if (ifStale && this.lastAttemptAt !== undefined && now - this.lastAttemptAt <= STALE_MS) {
      return Promise.resolve(this.deps.store.pullRequestStatus());
    }
    this.running = this.run(now).finally(() => {
      this.lastAttemptAt = this.now();
      this.running = undefined;
    });
    return this.running;
  }

  private publish(state: PullRequestRefreshStatus['state'], failedRepos = 0, backfillInProgress = false, lastRefreshedAt = this.deps.store.pullRequestStatus().lastRefreshedAt): PullRequestRefreshStatus {
    const status = { state, failedRepos, backfillInProgress, lastRefreshedAt };
    this.deps.store.setPullRequestStatus(status);
    this.deps.changed();
    return status;
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const result = await this.runGh(undefined, ['api', '--hostname', 'github.com', 'graphql', '--input', '-'], 30_000, JSON.stringify({ query, variables }));
    if (result.code !== 0 || result.truncated) throw new Error('GitHub API request failed');
    const body = JSON.parse(result.stdout) as { data?: T; errors?: unknown[] };
    if (!body.data || body.errors?.length) throw new Error('Incomplete GitHub API response');
    return body.data;
  }

  private async run(startedAt: number): Promise<PullRequestRefreshStatus> {
    try {
      if (!(this.deps.hasGh ?? ghBin)()) return this.publish('gh-missing');
      const auth = await this.runGh(undefined, ['api', '--hostname', 'github.com', 'user'], 15_000);
      if (auth.code === 4 || /HTTP 401|gh auth login/i.test(auth.stderr)) return this.publish('signed-out');
      if (auth.code !== 0 || auth.truncated) throw new Error('GitHub account check failed');
      const { id, login } = JSON.parse(auth.stdout) as { id?: number; login?: string };
      if (typeof id !== 'number' || typeof login !== 'string' || !login) throw new Error('GitHub account response is incomplete');
      return await this.refreshRepos(String(id), login, startedAt);
    } catch (e) {
      this.deps.log('warn', `pull request refresh failed: ${String(e)}`);
      return this.publish('partial');
    }
  }

  private async refreshRepos(accountId: string, login: string, startedAt: number): Promise<PullRequestRefreshStatus> {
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
        const records = await this.fetchRepo(repo, login, store.pullRequestCursor(key));
        store.upsertPullRequests(key, records, startedAt);
        refreshed = true;
      } catch (e) {
        failed.add(key);
        this.deps.log('warn', `PR analytics could not refresh ${repo}: ${String(e)}`);
      }
    }
    return this.publish(failed.size ? 'partial' : 'ok', failed.size, false,
      refreshed ? startedAt : store.pullRequestStatus().lastRefreshedAt);
  }

  private async fetchRepo(repo: string, login: string, cursor: number | undefined): Promise<PullRequestRecord[]> {
    const [owner, name] = repo.split('/');
    const records: PullRequestRecord[] = [];
    const since = cursor === undefined ? -Infinity : cursor - OVERLAP_MS;
    const author = login.toLowerCase();
    let after: string | null = null;
    while (true) {
      const result: { repository: { pullRequests: Page } } = await this.graphql(PAGE_QUERY, { owner, name, after });
      const { nodes, pageInfo } = result.repository.pullRequests;
      const ids: string[] = [];
      let reachedCursor = false;
      for (const pr of nodes) {
        if (timestamp(pr.updatedAt) < since) {
          reachedCursor = true;
          break;
        }
        if (pr.author?.login.toLowerCase() === author) ids.push(pr.id);
      }
      for (let i = 0; i < ids.length; i += DETAIL_BATCH) {
        const batch = ids.slice(i, i + DETAIL_BATCH);
        const details = await this.graphql<{ nodes: PullRequestDetails[] }>(DETAILS_QUERY, { ids: batch });
        if (details.nodes.length !== batch.length || details.nodes.some((pr, j) => pr?.id !== batch[j])) {
          throw new Error('Incomplete GitHub PR details');
        }
        records.push(...details.nodes.map((pr) => recordOf(repo, pr)));
      }
      if (reachedCursor || !pageInfo.hasNextPage) return records;
      if (!pageInfo.endCursor || pageInfo.endCursor === after) throw new Error('GitHub PR pagination did not advance');
      after = pageInfo.endCursor;
    }
  }
}
