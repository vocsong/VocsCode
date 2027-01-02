import { isGithubRepoSlug, parseGitHubPullRequestUrl } from '../shared/github-pull-request';
import { computeFile } from './bot-compute-gate';
import { git, withRepoGitMutex } from './git/exec';
import { gitCreatePr, gitPrFacts } from './git/github';
import { gitCommit } from './git/working-tree';

export interface Publication {
  cwd: string; branch: string; base: string; repository: string; parent: string;
  title: string; body: string;
}
export type Published = Pick<Publication, 'branch' | 'base' | 'repository'> & { url: string; head: string };

async function checked(cwd: string, ...args: string[]) {
  const result = await git(cwd, args);
  if (result.code !== 0 || result.truncated) throw Error('Cannot establish compute publication state');
  return result.stdout;
}

/** No agent-supplied endpoints, Git arguments, credentials or checkout paths. */
export async function verifyDestination(cwd: string, repository: string) {
  const allowed = [`https://github.com/${repository}`, `git@github.com:${repository}`];
  for (const flags of [[], ['--push']]) {
    const remote = (await checked(cwd, 'remote', 'get-url', ...flags, '--all', 'origin')).trim();
    if (!allowed.includes(remote.replace(/\.git$/, ''))) throw Error('Relink the authorized GitHub repository');
  }
}

/** Local owner action on the isolated compute worktree. Freeze a complete Git tree and show
 * its diff before asking for publication. No checkout hooks, checks or branch protection bypass. */
export async function preparePublication(input: Publication, authorize: () => void, destination = verifyDestination) {
  const { cwd, branch, base, repository, parent, title, body } = input;
  if (!isGithubRepoSlug(repository) || !/^[a-zA-Z0-9][\w./-]*$/.test(base) || base === branch || !title.trim() ||
      /[\r\n\0]/.test(title) || title.length > 256 || body.length > 16000) throw Error('Invalid host publication settings');
  const verify = async (commit: string) => {
    await destination(cwd, repository);
    if ((await checked(cwd, 'symbolic-ref', '--short', 'HEAD')).trim() !== branch ||
        (await checked(cwd, 'rev-parse', 'HEAD')).trim() !== commit) throw Error('Compute branch changed');
    authorize();
  };
  return withRepoGitMutex(cwd, 'prepare compute publication', async () => {
    await verify(parent);
    const status = await checked(cwd, 'status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '-z');
    const files = status.split('\0').filter(Boolean);
    if (!files.length) throw Error('No changes to publish');
    for (const line of files) {
      if (!/^(?: M|M |A |\?\?) /.test(line) || !await computeFile(cwd, 'Read', { file_path: line.slice(3) })) throw Error('Only ordinary worktree file changes may be published');
    }
    authorize();
    await checked(cwd, 'add', '--all', '--', '.');
    const tree = (await checked(cwd, 'write-tree')).trim();
    const diff = await checked(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--binary', parent, tree);
    const summary = `Commit and publish ${repository} ${branch} → ${base} (not merge)\n${title}\n${body}\n${diff}`;
    if (!diff || summary.length > 48000 || diff.includes('GIT binary patch')) throw Error('Review this change locally before publication');
    return { summary, publish: () => withRepoGitMutex(cwd, 'publish compute worktree', async (): Promise<Published> => {
      await verify(parent);
      if ((await checked(cwd, 'write-tree')).trim() !== tree || (await checked(cwd, 'diff', '--name-only')).trim() ||
          (await checked(cwd, 'ls-files', '--others', '--exclude-standard')).trim()) throw Error('Changes since approval');
      authorize();
      const commit = await gitCommit(cwd, title);
      if (!commit.ok || (await checked(cwd, 'rev-parse', 'HEAD^{tree}')).trim() !== tree ||
          (await checked(cwd, 'rev-parse', 'HEAD^')).trim() !== parent) throw Error('Commit failed or changed during checks');
      const head = (await checked(cwd, 'rev-parse', 'HEAD')).trim();
      const result = await gitCreatePr(cwd, base, branch, { title, body, draft: false }, { commit: head, authorize: () => verify(head) });
      const url = result.url;
      if (!result.ok || !url || parseGitHubPullRequestUrl(url)?.url !== url || !url.startsWith(`https://github.com/${repository}/pull/`)) throw Error('Unconfirmed publication; inspect the host before retrying');
      return { url, head, branch, base, repository };
    }) };
  });
}

export async function readyForDecision(pr: Published) {
  const facts = await gitPrFacts({ url: pr.url });
  return !!facts && facts.url === pr.url && facts.state === 'open' && facts.branch === pr.branch && facts.head === pr.head &&
    facts.base === pr.base && !facts.conflicts && !facts.incomplete && facts.checks === 'passed' && facts.merge === 'ready' &&
    (!facts.decision || facts.decision === 'APPROVED');
}
