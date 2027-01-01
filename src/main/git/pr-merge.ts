/** Dialog merges target a GitHub PR, never a same-named branch in the current checkout. */
import { z } from 'zod';
import { githubRepoFromUrl, parseGitHubPullRequestUrl } from '../../shared/github-pull-request';
import type { GitMergePreview, GitMergeRequest } from '../../shared/types';
import { gh, ghBin, GH_REQUIRED, type PrResult } from './exec';

/** GitHub works this out some moments after a pull request or its base changed. */
export const UNCONFIRMED = 'GitHub has not confirmed mergeability yet. Retry in a moment.';

const previewQuery = `query MergePreview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    viewerPermission squashMergeAllowed mergeCommitAllowed
    pullRequest(number: $number) {
      id url state isDraft isMergeQueueEnabled headRefOid headRefName baseRefName mergeable mergeStateStatus
      squashTitle: viewerMergeHeadlineText(mergeType: SQUASH)
      squashBody: viewerMergeBodyText(mergeType: SQUASH)
      mergeTitle: viewerMergeHeadlineText(mergeType: MERGE)
      mergeBody: viewerMergeBodyText(mergeType: MERGE)
    }
  }
}`;
const mergeMutation = `mutation ConfirmMerge($input: MergePullRequestInput!) {
  mergePullRequest(input: $input) { pullRequest { id merged mergeCommit { oid } } }
}`;

const repositorySchema = z.object({
  viewerPermission: z.string().nullable(), squashMergeAllowed: z.boolean(), mergeCommitAllowed: z.boolean(),
  pullRequest: z.object({
    id: z.string().min(1), url: z.string(), state: z.string(), isDraft: z.boolean(), isMergeQueueEnabled: z.boolean(),
    headRefOid: z.string().regex(/^[a-f0-9]{40}$/), headRefName: z.string().min(1), baseRefName: z.string().min(1),
    mergeable: z.string(), mergeStateStatus: z.string(),
    squashTitle: z.string().nullable(), squashBody: z.string().nullable(), mergeTitle: z.string().nullable(), mergeBody: z.string().nullable()
  })
});

// JSON on stdin keeps multiline commit text out of argv, shell parsing and command diagnostics.
async function graphql<T>(query: string, variables: object, schema: z.ZodType<T>): Promise<T> {
  const r = await gh(undefined, ['api', 'graphql', '--hostname', 'github.com', '--input', '-'], 30_000, JSON.stringify({ query, variables }));
  if (r.truncated || r.timedOut) throw new Error('Incomplete response. Check the PR on GitHub before retrying.');
  if (r.code !== 0) throw new Error(r.stderr.trim() || 'GitHub request failed.');
  const result = z.object({ data: schema, errors: z.never().optional() }).safeParse(JSON.parse(r.stdout));
  if (!result.success) throw new Error('Could not verify the pull request on GitHub.');
  return result.data.data;
}

async function loadMerge(url: string, inline = false): Promise<{ id: string; preview: GitMergePreview }> {
  const link = parseGitHubPullRequestUrl(url);
  const slug = link && githubRepoFromUrl(link.url);
  if (!link || !slug || link.url !== url) throw new Error('Invalid GitHub pull request link.');
  if (!ghBin()) throw new Error(GH_REQUIRED);
  const [owner, repo] = slug.split('/');
  const { repository } = await graphql(previewQuery, { owner, repo, number: link.number }, z.object({ repository: repositorySchema }));
  const pr = repository.pullRequest;
  if (pr.url.toLowerCase() !== url.toLowerCase()) throw new Error('GitHub returned a different pull request.');
  if (pr.state !== 'OPEN' || pr.isDraft) throw new Error('Only open, non-draft pull requests can be merged.');
  if (!['WRITE', 'MAINTAIN', 'ADMIN'].includes(repository.viewerPermission ?? '')) throw new Error('Your GitHub account does not have write access to this repository.');
  if (pr.isMergeQueueEnabled) throw new Error('This branch uses a merge queue. Open GitHub to join the queue.');
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') throw new Error('Resolve the merge conflicts before merging.');
  if (pr.mergeStateStatus === 'BEHIND') throw new Error('Update the PR branch before merging.');
  if (pr.mergeStateStatus === 'BLOCKED') throw new Error('GitHub is blocking this merge. Check required reviews and status checks.');
  if (pr.mergeable !== 'MERGEABLE' || !['CLEAN', 'UNSTABLE', 'HAS_HOOKS'].includes(pr.mergeStateStatus)) {
    throw new Error(UNCONFIRMED);
  }
  if (inline && pr.mergeStateStatus !== 'CLEAN') throw new Error('Review the latest checks in the PR before merging.');
  const drafts: GitMergePreview['drafts'] = {};
  if (repository.squashMergeAllowed && pr.squashTitle) drafts.SQUASH = { title: pr.squashTitle, body: pr.squashBody ?? '' };
  if (repository.mergeCommitAllowed && pr.mergeTitle) drafts.MERGE = { title: pr.mergeTitle, body: pr.mergeBody ?? '' };
  if (!drafts.SQUASH && !drafts.MERGE) throw new Error('Neither squash nor merge commits are available. Open GitHub for other options.');
  const preview: GitMergePreview = { head: pr.headRefOid, base: pr.baseRefName, branch: pr.headRefName, drafts };
  if (pr.mergeStateStatus === 'HAS_HOOKS') preview.hasHooks = true;
  if (pr.mergeStateStatus === 'UNSTABLE') preview.warning = 'Not all checks have passed. Review them on GitHub before merging.';
  return { id: pr.id, preview };
}

export async function previewMerge(url: string): Promise<GitMergePreview | { error: string }> {
  try {
    return (await loadMerge(url)).preview;
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** `wanted` is asked last of all, once everything GitHub has to be asked first is known: whether to send it after all. */
export async function mergePullRequest(request: GitMergeRequest, inline = false, wanted: () => boolean = () => true): Promise<PrResult> {
  try {
    // Recheck the target and policy after editing. GitHub enforces the head atomically at mutation time.
    const { id, preview } = await loadMerge(request.url, inline);
    const draft = preview.drafts[request.method];
    if (preview.head !== request.head || preview.base !== request.base || !draft ||
      (inline && (draft.title !== request.title || draft.body !== request.body))) {
      return { ok: false, output: 'The PR or its merge options changed. Cancel and review the latest version.' };
    }
    if (!wanted()) return { ok: false, output: 'It was taken back before it was sent.' };
    const input = { pullRequestId: id, expectedHeadOid: request.head, mergeMethod: request.method, commitHeadline: request.title, commitBody: request.body };
    const { mergePullRequest: { pullRequest: { mergeCommit } } } = await graphql(mergeMutation, { input }, z.object({
      mergePullRequest: z.object({ pullRequest: z.object({ id: z.literal(id), merged: z.literal(true), mergeCommit: z.object({ oid: z.string() }).nullish().catch(undefined) }) })
    }));
    return { ok: true, url: request.url, ...(mergeCommit ? { commit: mergeCommit.oid } : {}) };
  } catch (e) {
    return { ok: false, output: (e as Error).message };
  }
}
