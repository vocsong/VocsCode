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

export function githubPrChecks(rollup: unknown): Checks {
  if (!Array.isArray(rollup)) return 'unknown';
  if (!rollup.length) return 'none';
  const states = rollup.map(checkState);
  return states.includes('failed') ? 'failed' : states.includes('running') ? 'running' : states.includes('unknown') ? 'unknown' : 'passed';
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
