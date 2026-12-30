/** Turns GitHub's answer about one pull request into facts, hosted runs and people's decisions. */
import { z } from 'zod';
import { githubRepoFromUrl, parseGitHubPullRequestUrl } from '../../shared/github-pull-request';
import type { CheckResult, CheckRun, Decision } from '../../shared/verification';

export const PULL_REQUEST_FIELDS = [
  'number', 'url', 'state', 'isDraft', 'baseRefName', 'headRefName', 'baseRefOid', 'headRefOid', 'statusCheckRollup', 'comments', 'reviews'
].join(',');

const commit = z.string().regex(/^[a-f0-9]{40}$/);
const author = z.looseObject({ login: z.string() }).nullish();
const pullRequestSchema = z.looseObject({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.string(),
  isDraft: z.boolean(),
  baseRefName: z.string().min(1),
  headRefName: z.string().min(1),
  baseRefOid: commit,
  headRefOid: commit,
  statusCheckRollup: z.array(z.looseObject({
    __typename: z.string(), name: z.string().optional(), workflowName: z.string().optional(), status: z.string().optional(),
    conclusion: z.string().nullish(), startedAt: z.string().nullish(), completedAt: z.string().nullish(), detailsUrl: z.string().nullish()
  })).nullable(),
  comments: z.array(z.looseObject({
    id: z.string(), url: z.string(), author, authorAssociation: z.string(), body: z.string(), createdAt: z.string(),
    includesCreatedEdit: z.boolean(), isMinimized: z.boolean()
  })),
  reviews: z.array(z.looseObject({
    id: z.string(), author, authorAssociation: z.string(), state: z.string(), submittedAt: z.string().nullish(),
    commit: z.looseObject({ oid: z.string() }).nullish()
  }))
});
type PullRequestAnswer = z.infer<typeof pullRequestSchema>;

/** A hosted run with the workflow that produced it: a check name alone can be used by anyone. */
export interface HostedRun { workflow: string; run: CheckRun }

export interface PullRequestFacts {
  repository: string;
  number: number;
  open: boolean;
  draft: boolean;
  baseBranch: string;
  headBranch: string;
  base: string;
  head: string;
  hosted: HostedRun[];
  decisions: Decision[];
}

const RESULTS: Record<string, CheckResult> = {
  SUCCESS: 'passed', FAILURE: 'failed', TIMED_OUT: 'error', STARTUP_FAILURE: 'error', ACTION_REQUIRED: 'blocked',
  CANCELLED: 'blocked', STALE: 'stale', SKIPPED: 'skipped', NEUTRAL: 'skipped'
};
/** GitHub writes year 1 for "not yet". */
const time = (value: string | null | undefined): string | null =>
  value && Date.parse(value) > 0 ? value : null;

function hostedRuns(pr: PullRequestAnswer, repository: string, testedBases: Record<string, string>): HostedRun[] {
  return (pr.statusCheckRollup ?? []).flatMap((item) => {
    if (item.__typename !== 'CheckRun' || !item.name) return [];
    const url = item.detailsUrl ?? undefined;
    const startedAt = time(item.startedAt);
    const finishedAt = time(item.completedAt);
    const done = item.status === 'COMPLETED' && finishedAt !== null;
    return [{
      workflow: item.workflowName ?? '',
      run: {
        schemaVersion: 1,
        id: url ?? `${item.workflowName ?? ''}/${item.name}/${startedAt ?? ''}`,
        check: item.name,
        binding: {
          repository, pullRequest: pr.number, base: (url && testedBases[url]) || null, head: pr.headRefOid,
          patchId: null, policySha256: null, taskSha256: null
        },
        runner: { role: 'ci', name: item.workflowName || 'GitHub' },
        environment: { platform: null, arch: null, node: null },
        tests: { expected: null, run: null, skipped: null, failed: null },
        result: done ? RESULTS[item.conclusion ?? ''] ?? 'error' : 'pending',
        startedAt,
        finishedAt,
        artifacts: url ? [{ name: 'Log', url }] : [],
        cost: { durationMs: startedAt && finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : null, usd: null }
      }
    }];
  });
}

const WAIVES = /\bwaive[sdr]?\b|\bwaiving\b/i;
const NEGATED = /\b(?:not|never|no longer|cannot|\w+n['’]t)\s+(?:\w+\s+){0,2}waiv/i;
const WITHDRAWN = /\b(?:withdraw|withdrawn|revoke|revoked|rescind|rescinded)\b/i;
const CHECK_ID = /(?<![\w./-])[a-z][a-z0-9-]*\.[a-z0-9][a-z0-9-]*(?![\w/-]|\.\w)/g;

/** Quotes and code blocks repeat other people's words. */
const ownWords = (text: string): string =>
  text.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?^ {0,3}\1.*$/gm, '').replace(/^\s*>.*$/gm, '').replace(/<!--[\s\S]*?-->/g, '');
const headsIn = (text: string): Set<string> => new Set(text.match(/(?<![a-f0-9])[a-f0-9]{40}(?![a-f0-9])/g));

/**
 * Reads an owner waiver written in the usual list form: one full commit, a list item per check (or
 * one "Waived checks:" line), why it was not run, and the accepted risk. Anything looser counts for
 * nothing; the check then stays open and a clearer comment fixes it.
 */
function waivers(comment: PullRequestAnswer['comments'][number], repository: string, pullRequest: number): Decision[] {
  const body = ownWords(comment.body);
  const heads = headsIn(body);
  const [head] = heads;
  if (!WAIVES.test(body) || NEGATED.test(body) || WITHDRAWN.test(body) || heads.size !== 1 || !head) return [];
  const plain = body.replace(/[*`\\]/g, '');
  const riskAt = plain.search(/\brisks?\b[^\n:]*:|\baccept\b[^\n]*\brisk/i);
  const general = /^[-\s\d.]*(?:reason|why)\b[^\n:]*:\s*(\S[^\n]*)/im.exec(plain)?.[1] ?? null;
  const checks = new Map<string, string | null>();
  for (const line of (riskAt < 0 ? plain : plain.slice(0, riskAt)).split('\n')) {
    const item = /^\s*(?:[-+]|\d+\.)\s+(.*)$/.exec(line)?.[1] ?? '';
    const named = /^(?:waived\s+checks?|checks?\s+waived)\b[^:]*:\s*(.*)$/i.exec(item || line.trim())?.[1];
    if (named !== undefined) {
      for (const id of named.match(CHECK_ID) ?? []) checks.set(id, general);
      continue;
    }
    const own = /^([a-z][a-z0-9-]*\.[a-z0-9][a-z0-9-]*)\s*(?:[:—–-]\s*(.*))?$/.exec(item);
    // "Run, two failed" is not a check nobody ran.
    if (own?.[1] && !/\bfail/i.test(own[2] ?? '')) checks.set(own[1], own[2] || general);
  }
  const risk = riskAt < 0 ? null : plain.slice(riskAt).trim().slice(0, 1000) || null;
  const ended = comment.isMinimized ? 'the comment was hidden'
    : comment.includesCreatedEdit ? 'the comment was edited afterwards, so it is unclear who wrote it' : undefined;
  return [...checks].map(([check, reason]) => ({
    schemaVersion: 1,
    id: `${comment.url}:${check}`,
    kind: 'waiver',
    subject: { repository, pullRequest, head, check },
    policySha256: null,
    who: { name: comment.author?.login ?? 'unknown', kind: 'person', role: comment.author && comment.authorAssociation === 'OWNER' ? 'owner' : 'other' },
    source: { kind: 'github-comment', url: comment.url },
    outcome: 'given',
    reason,
    risk,
    limits: [],
    at: comment.createdAt,
    ...(ended ? { ended: { at: comment.createdAt, why: ended } } : {})
  }));
}

function commentDecisions(pr: PullRequestAnswer, repository: string): Decision[] {
  const decisions: Decision[] = [];
  for (const comment of [...pr.comments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))) {
    if (comment.authorAssociation === 'OWNER' && WAIVES.test(comment.body) && WITHDRAWN.test(comment.body)) {
      for (const decision of decisions) decision.ended ??= { at: comment.createdAt, why: 'the owner withdrew it' };
    }
    const body = ownWords(comment.body);
    if (comment.authorAssociation === 'OWNER' && NEGATED.test(body)) {
      // "I do not waive …" takes back what it names, or everything if it names nothing.
      const [heads, checks] = [headsIn(body), new Set(body.match(CHECK_ID))];
      for (const decision of decisions) {
        const { head, check = '' } = decision.subject;
        if ((!heads.size || heads.has(head)) && (!checks.size || checks.has(check))) decision.ended ??= { at: comment.createdAt, why: 'the owner wrote later that it is not waived' };
      }
    }
    decisions.push(...waivers(comment, repository, pr.number));
  }
  return decisions;
}

const REVIEW_OUTCOMES: Record<string, Decision['outcome']> = { APPROVED: 'given', DISMISSED: 'given', CHANGES_REQUESTED: 'refused' };
/** Anyone may press Approve on a public repository. */
const MEMBERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

function reviewDecisions(pr: PullRequestAnswer, repository: string): Decision[] {
  return pr.reviews.flatMap((review) => {
    const outcome = REVIEW_OUTCOMES[review.state];
    if (!outcome || !review.commit || !review.submittedAt) return [];
    return [{
      schemaVersion: 1,
      id: review.id,
      kind: 'review',
      subject: { repository, pullRequest: pr.number, head: review.commit.oid },
      policySha256: null,
      who: {
        name: review.author?.login ?? 'unknown', kind: 'person',
        role: review.authorAssociation === 'OWNER' ? 'owner' : MEMBERS.has(review.authorAssociation) ? 'reviewer' : 'other'
      },
      source: { kind: 'github-review' },
      outcome,
      reason: null,
      risk: null,
      limits: [],
      at: review.submittedAt,
      ...(review.state === 'DISMISSED' ? { ended: { at: review.submittedAt, why: 'the review was dismissed' } } : {})
    }];
  });
}

/** `testedBases` maps a run's address to the target commit it was merged with, where someone confirmed that. */
export function parsePullRequest(value: unknown, testedBases: Record<string, string> = {}): PullRequestFacts | undefined {
  const { data: pr } = pullRequestSchema.safeParse(value);
  const repository = githubRepoFromUrl(pr?.url);
  if (!pr || !repository || parseGitHubPullRequestUrl(pr.url)?.number !== pr.number) return undefined;
  return {
    repository,
    number: pr.number,
    open: pr.state === 'OPEN',
    draft: pr.isDraft,
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    base: pr.baseRefOid,
    head: pr.headRefOid,
    hosted: hostedRuns(pr, repository, testedBases),
    decisions: [...commentDecisions(pr, repository), ...reviewDecisions(pr, repository)]
  };
}
