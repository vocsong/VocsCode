import { gh, git } from '../git/exec';

export class UnconfirmedIssueError extends Error {}

/** Use an explicit GitHub target rather than gh's default repo (which can be an upstream fork parent). */
export async function createAssignmentIssue(root: string, title: string, brief: string, criteria: string[]): Promise<string> {
  const origin = await git(root, ['remote', 'get-url', 'origin']);
  const repo = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(origin.stdout.trim())?.[1];
  if (origin.code !== 0 || origin.truncated || !repo || /\/(?:\.|\.\.)$/.test(repo)) {
    throw new Error('Creating an issue needs a GitHub origin remote. Paste an existing issue URL or turn off issue creation to continue.');
  }
  const body = criteria.length ? `${brief}\n\n## Acceptance criteria\n\n${criteria.map((c) => `- [ ] ${c}`).join('\n')}` : brief;
  // Keep user text in stdin, not in the command line or the runner's argv diagnostics.
  const result = await gh(root, ['api', '--hostname', 'github.com', '--method', 'POST', `repos/${repo}/issues`, '--input', '-', '--jq', '.html_url'], 30_000, JSON.stringify({ title, body }));
  const url = result.stdout.trim();
  // GitHub may return a canonical URL different from origin after a repository rename.
  if (result.code !== 0 || result.truncated || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d{1,9}$/.test(url)) {
    throw new UnconfirmedIssueError(`Could not confirm a new GitHub issue in ${repo}. Check GitHub and paste the issue URL if it exists, or turn off issue creation. To try creating it again, check gh sign-in and issue access, then reopen the form.`);
  }
  return url;
}
