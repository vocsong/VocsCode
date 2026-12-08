/** Identifies a GitHub PR overview and builds a canonical URL for GitHub CLI. */
export function parseGitHubPullRequestUrl(href: string): { number: number; url: string } | undefined {
  if (!/^https?:\/\//i.test(href)) return;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return;
  }
  if (url.hostname !== 'github.com' || url.username || url.password || url.port) return;
  const match = /^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?$/.exec(url.pathname);
  if (!match) return;
  const [, owner, repo, id] = match;
  const number = Number(id);
  if (!Number.isSafeInteger(number)) return;
  return { number, url: `https://github.com/${owner}/${repo}/pull/${number}` };
}

/** Validates a GitHub `owner/repo` slug used to expand `PR #N` references. */
export function isGithubRepoSlug(slug: string | undefined): slug is string {
  return !!slug && /^[\w.-]+\/[\w.-]+$/.test(slug) && !slug.includes('..');
}

/** Extracts `owner/repo` from a GitHub URL (for example a session's observed PR URL). */
export function githubRepoFromUrl(href: string | undefined): string | undefined {
  if (!href || !/^https?:\/\//i.test(href)) return undefined;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (url.hostname !== 'github.com' || url.username || url.password || url.port) return undefined;
  const match = /^\/([\w.-]+)\/([\w.-]+)(?:\/|$)/.exec(url.pathname);
  const slug = match ? `${match[1]}/${match[2]}` : undefined;
  return isGithubRepoSlug(slug) ? slug : undefined;
}

/** Matches explicit pull-request shorthand (`PR #27`, `pull request #27`) without catching bare issues. */
const PR_SHORTHAND_SOURCE = '\\b(?:PR|pull\\s+request)\\s+#([1-9]\\d*)\\b';
const PR_SHORTHAND_TEST = new RegExp(PR_SHORTHAND_SOURCE, 'i');

export function matchPullRequestShorthand(text: string): IterableIterator<RegExpExecArray> {
  return text.matchAll(new RegExp(PR_SHORTHAND_SOURCE, 'gi'));
}

export function containsPullRequestShorthand(text: string): boolean {
  return PR_SHORTHAND_TEST.test(text);
}
