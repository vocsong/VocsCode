import type { SessionPullRequest } from '../../shared/types';

type Checks = SessionPullRequest['checks'];
type Merge = SessionPullRequest['merge'];

function checkState(raw: unknown): Checks {
  if (!raw || typeof raw !== 'object') return 'unknown';
  const check = raw as Record<string, unknown>;
  if (check.__typename === 'StatusContext') {
    switch (check.state) {
      case 'SUCCESS': return 'passed';
      case 'PENDING': case 'EXPECTED': return 'running';
      case 'ERROR': case 'FAILURE': return 'failed';
      default: return 'unknown';
    }
  }
  if (check.__typename !== 'CheckRun') return 'unknown';
  switch (check.status) {
    case 'QUEUED': case 'IN_PROGRESS': case 'WAITING': case 'REQUESTED': case 'PENDING': return 'running';
    case 'COMPLETED':
      switch (check.conclusion) {
        case 'SUCCESS': case 'NEUTRAL': case 'SKIPPED': return 'passed';
        case 'FAILURE': case 'CANCELLED': case 'TIMED_OUT': case 'ACTION_REQUIRED': case 'STALE': case 'STARTUP_FAILURE': return 'failed';
        default: return 'unknown';
      }
    default: return 'unknown';
  }
}

const combined = (states: Checks[]): Checks =>
  states.includes('failed') ? 'failed' : states.includes('running') ? 'running' : states.includes('unknown') ? 'unknown' : 'passed';

/** What `gh` lists. It doesn't say which run an entry is of, so every entry counts: see `newestChecks`. */
export function githubPrChecks(rollup: unknown): Checks {
  if (!Array.isArray(rollup)) return 'unknown';
  return rollup.length ? combined(rollup.map(checkState)) : 'none';
}

/** Everything `newestChecks` needs to tell the checks of one commit apart and put them in order. */
export const COMMIT_CHECKS_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!, $after: String) {
  repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit {
    checkSuites(first: 100) { nodes { status workflowRun { runNumber runAttempt event workflow { databaseId } } } }
    statusCheckRollup { contexts(first: 100, after: $after) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        __typename
        ... on CheckRun { name status conclusion startedAt completedAt checkSuite { workflowRun { runNumber runAttempt event workflow { databaseId } } } }
        ... on StatusContext { context state createdAt creator { login } }
      }
    } }
  } } }
}`;

interface WorkflowRun { runNumber?: unknown; runAttempt?: unknown; event?: unknown; workflow?: { databaseId?: unknown } | null }
export interface CheckSuite { status?: unknown; workflowRun?: WorkflowRun | null }
export interface CommitCheck {
  __typename?: unknown; name?: unknown; status?: unknown; conclusion?: unknown; startedAt?: unknown; completedAt?: unknown; checkSuite?: CheckSuite | null;
  context?: unknown; state?: unknown; createdAt?: unknown; creator?: { login?: unknown } | null;
}

/** A run of a workflow. Another event may test other code (a push its head, a pull request the merge), so it is another workflow here. */
function runOf(suite: CheckSuite | null | undefined): { workflow: string; number: number; attempt: number } | undefined {
  const run = suite?.workflowRun;
  const id = run?.workflow?.databaseId;
  if (typeof id !== 'number' || typeof run?.event !== 'string' || typeof run.runNumber !== 'number' || typeof run.runAttempt !== 'number') return;
  return { workflow: `${id} ${run.event}`, number: run.runNumber, attempt: run.runAttempt };
}

/** False when either time is missing. */
const after = (later: unknown, earlier: unknown): boolean => typeof later === 'string' && typeof earlier === 'string' && Date.parse(later) > Date.parse(earlier);

/** Ended without a verdict on the code, so it can't take a real failure's place. */
const NO_VERDICT: unknown[] = ['CANCELLED', 'SKIPPED', 'STALE'];

/**
 * The checks of one commit, counting only the newest result of each. An older one goes only when the newer
 * is surely of the same check and surely later. Otherwise both count, since a bot may merge on "passed".
 */
export function newestChecks(checks: readonly CommitCheck[], suites: readonly CheckSuite[]): Checks {
  const entries = checks.map((check) => {
    const run = check.__typename === 'CheckRun' ? runOf(check.checkSuite) : undefined;
    return { check, run, state: checkState(check), key: run && typeof check.name === 'string' ? `${run.workflow} ${check.name}` : undefined };
  });
  type Entry = (typeof entries)[number];
  // Two jobs of one name in a run: which of them a newer result is of can't be told.
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const { key, run } of entries) {
    if (!key || !run) continue;
    const inRun = `${run.number} ${key}`;
    if (seen.has(inRun)) repeated.add(key);
    seen.add(inRun);
  }
  const replaces = (newer: Entry, older: Entry): boolean => {
    const a = newer.check, b = older.check;
    if (a.__typename === 'StatusContext' && b.__typename === 'StatusContext') {
      return typeof a.context === 'string' && a.context === b.context && typeof a.creator?.login === 'string' && a.creator.login === b.creator?.login && after(a.createdAt, b.createdAt);
    }
    if (!newer.key || newer.key !== older.key || repeated.has(newer.key) || !newer.run || !older.run) return false;
    if (newer.run.number <= older.run.number || b.status !== 'COMPLETED') return false;
    if (NO_VERDICT.includes(a.conclusion) && b.conclusion !== 'CANCELLED') return false;
    // An older run that was run again may have ended after the newer one.
    return older.run.attempt === 1 || after(a.startedAt, b.completedAt);
  };
  const working = suites.flatMap((suite) => (typeof suite.status === 'string' && suite.status !== 'COMPLETED' ? runOf(suite) ?? [] : []));
  // A job that waits for others is not listed until they end. Until then its failure in the older run is no news, nor a pass.
  const awaited = ({ run }: Entry): boolean => run?.attempt === 1 && working.some((newer) => newer.workflow === run.workflow && newer.number > run.number);
  return combined(entries.filter((older) => !entries.some((newer) => replaces(newer, older)))
    .map((entry) => (entry.state === 'failed' && awaited(entry) ? 'running' : entry.state)));
}

/** CLEAN is GitHub's repo-wide gate signal; a successful check alone does not make a PR ready. */
export function githubPrReadiness(pr: Record<string, unknown>, checks: Checks): Merge {
  if (pr.isDraft === true || pr.mergeable === 'CONFLICTING') return 'blocked';
  switch (pr.mergeStateStatus) {
    case 'BLOCKED': case 'BEHIND': case 'DIRTY': case 'DRAFT': return 'blocked';
    // A new head can briefly have no published check results. Never paint it green on that basis.
    case 'CLEAN': return pr.isDraft === false && pr.mergeable === 'MERGEABLE' && checks === 'passed' ? 'ready' : 'unknown';
    default: return 'unknown';
  }
}
