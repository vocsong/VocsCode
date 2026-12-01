import { parseGitHubPullRequestUrl } from '../../../shared/github-pull-request';
import type { SessionMeta } from '../../../shared/types';
import { invoke } from '../api';
import { toastError } from '../store';
import { Button, Icon } from './ui';

type PullRequest = NonNullable<SessionMeta['pullRequest']>;

const CHECKS: Record<PullRequest['checks'], string> = {
  running: 'Checks running',
  passed: 'Checks passed',
  failed: 'Checks failed',
  none: 'No checks reported',
  unknown: 'Checks unavailable'
};

const MERGE: Record<PullRequest['merge'], string> = {
  ready: 'Ready to merge',
  blocked: 'Blocked',
  unknown: 'Readiness unknown'
};

export function PullRequestStatus({ pullRequest }: { pullRequest: PullRequest }) {
  const { url, number, checks, merge } = pullRequest;
  const target = parseGitHubPullRequestUrl(url);
  return (
    <div className="ongoing-strip pull-request-status">
      <div className="ongoing-head">
        <Icon name="activity" size={12} />
        <span className="ongoing-headline">PR #{number}</span>
        <div className="pull-request-status-labels" role="status" aria-label="Pull request status" aria-live="polite" aria-atomic="true">
          <span data-checks={checks}>{CHECKS[checks]}</span>{' '}
          <span data-merge={merge}>{MERGE[merge]}</span>
        </div>
        {target?.number === number && (
          <>
            <span className="spacer" />
            <Button size="sm" variant="ghost" icon="external" aria-label={`Open PR #${number} on GitHub`} title={target.url}
              onClick={() => void invoke('app:openExternal', { url: target.url }).catch(toastError)}>
              GitHub
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
