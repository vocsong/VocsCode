/**
 * The exact commit that would land (S15): the target's tip T plus one change, made in a scratch repository. It only
 * reads the target; `write.ts` is the one place that moves it.
 *
 * A rehearsal. It opens nothing but a local bare repository marked as disposable, so no real project gets here, and
 * nothing in the app calls it. Direct writes to a real branch are S26 and need the owner's approval.
 *
 * `combine` puts one change on any commit, so a batch (S16, `batch.ts`) is the same step again on its own result.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BRANCH_NAME_RE, failure, gitBin, timedOut, type GitRun } from '../git/exec';
import { runCapture } from '../runtime';

/** One reviewed change: the branch it is on in the target's repository, and the commit that was reviewed. */
export interface Change { id: string; branch: string; head: string; title: string }
/** `squash`: one commit on T. `merge`: a merge of the head into T. */
export type Method = 'squash' | 'merge';

/** What was built, and what has to pass on it. Another T, head or order is another candidate. */
export interface Candidate {
  target: string;
  /** T: the target's tip it was built on, and the value the target must still have. */
  base: string;
  method: Method;
  /** In order, each with the commit it became. */
  members: Array<Change & { commit: string }>;
  tree: string;
  /** I: what has to be checked out, and the only commit that may land. */
  commit: string;
  /** Fixed before anything runs. */
  checks: string[];
}

export interface BuildRequest { target: string; change: Change; method: Method; checks: readonly string[]; author: { name: string; email: string } }
/** `conflict` and `newer` go back to the change's builder; the app never solves one. */
export type Built = { state: 'built'; candidate: Candidate } | { state: 'conflict'; base: string; files: string[] } | { state: 'newer' | 'empty'; base: string };

const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** Git without the user's settings, hooks and inherited `GIT_*`, one of which could point it at another repository. */
function plain(cwd: string, args: readonly string[], input?: string): Promise<GitRun> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  return runCapture(gitBin(), ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd, timeoutMs: 60_000, ...(input === undefined ? {} : { input }),
    env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', LC_ALL: 'C' }
  });
}
export const bareGit = (dir: string, args: readonly string[], input?: string): Promise<GitRun> => plain(dir, [`--git-dir=${dir}`, ...args], input);

const output = (run: GitRun): string => {
  if (run.code !== 0 || timedOut(run) || run.truncated) throw new Error(failure(run));
  return run.stdout.trim();
};
export const askGit = async (dir: string, args: readonly string[], input?: string): Promise<string> => output(await bareGit(dir, args, input));

const branchRef = (name: string): string => {
  if (!BRANCH_NAME_RE.test(name)) throw new Error('This is no branch name.');
  return `refs/heads/${name}`;
};

/** A repository somebody made to be thrown away. Only `open` makes one of these. */
export class DisposableTarget {
  private constructor(readonly dir: string) {}

  static async open(dir: string): Promise<DisposableTarget> {
    if (!path.isAbsolute(dir)) throw new Error('The rehearsal needs a local folder.');
    const real = await fs.realpath(dir);
    const setting = async (...args: string[]) => (await bareGit(real, ['config', '--local', ...args])).stdout.trim();
    const marked = await setting('--type=bool', '--get', 'vocs.disposable') === 'true' && await setting('--type=bool', '--get', 'core.bare') === 'true';
    if (!marked || await setting('--get-regexp', '^remote\\.')) throw new Error('This repository is not marked as disposable, so the app doesn’t write to it.');
    return new DisposableTarget(real);
  }

  /** Undefined: there is no such branch. Throws if it can't tell. */
  async tip(branch: string): Promise<string | undefined> {
    const run = await bareGit(this.dir, ['rev-parse', '--verify', '--quiet', `${branchRef(branch)}^{commit}`]);
    return run.code === 1 && !run.stderr.trim() ? undefined : output(run);
  }
}

/** The tree of both together, or the files they conflict in. */
async function mergeTree(workspace: string, onto: string, head: string): Promise<{ tree: string } | { files: string[] }> {
  const run = await bareGit(workspace, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', onto, head]);
  const [tree = '', ...files] = run.stdout.split('\0').filter(Boolean);
  if (run.code !== 0 && run.code !== 1 || timedOut(run) || run.truncated || !COMMIT.test(tree)) throw new Error(failure(run));
  return run.code === 0 ? { tree } : { files };
}

/** Puts one change on `onto`. What both already share is not applied again. */
export async function combine(workspace: string, onto: string, change: Change, { method, author }: Pick<BuildRequest, 'method' | 'author'>): Promise<{ tree: string; commit: string } | { files: string[] }> {
  const merged = await mergeTree(workspace, onto, change.head);
  if ('files' in merged) return merged;
  const parents = [onto, ...(method === 'merge' ? [change.head] : [])].flatMap((parent) => ['-p', parent]);
  return { tree: merged.tree, commit: await askGit(workspace, ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit-tree', merged.tree, ...parents, '-F', '-'], `${change.title}\n`) };
}

const keptAs = (commit: string): string => `refs/candidates/${commit}`;

/** So that Git doesn't clean it up, and `checkOut` and `deliver` find it. */
export const keep = (workspace: string, commit: string): Promise<string> => askGit(workspace, ['update-ref', keptAs(commit), commit]);

/** Gets T and these branches, as they are at one moment, into `workspace`, an empty folder or one this has used before. */
export async function readIn(host: DisposableTarget, workspace: string, target: string, branches: readonly string[]): Promise<{ base: string; heads: string[] }> {
  output(await plain(workspace, ['init', '--quiet', '--bare', workspace]));
  const refs = [target, ...branches].map((name, index) => ({ from: branchRef(name), to: `refs/read/${index}` }));
  await askGit(workspace, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', host.dir, ...refs.map(({ from, to }) => `+${from}:${to}`)]);
  const [base, ...heads] = await Promise.all(refs.map(({ to }) => askGit(workspace, ['rev-parse', '--verify', `${to}^{commit}`])));
  if (!base || heads.length !== branches.length || !heads.every(Boolean)) throw new Error('Git doesn’t say where the branches are.');
  return { base, heads };
}

/** Reads T and the change as they are now, and builds I in `workspace`. */
export async function buildCandidate(host: DisposableTarget, workspace: string, { target, change, method, checks, author }: BuildRequest): Promise<Built> {
  if (!checks.length) throw new Error('Nothing was named that has to pass, so nothing could land.');
  if (!COMMIT.test(change.head)) throw new Error('The change needs its full commit id.');
  const { base, heads: [head] } = await readIn(host, workspace, target, [change.branch]);
  if (head !== change.head) return { state: 'newer', base };
  const made = await combine(workspace, base, change, { method, author });
  if ('files' in made) return { state: 'conflict', base, files: made.files };
  if (made.tree === await askGit(workspace, ['rev-parse', `${base}^{tree}`])) return { state: 'empty', base };
  await keep(workspace, made.commit);
  return { state: 'built', candidate: { target, base, method, members: [{ ...change, commit: made.commit }], ...made, checks: [...checks] } };
}

/** Puts exactly I into `folder`, a new empty one, for the checks. What they ran on is for the runner to say (X). */
export async function checkOut(workspace: string, { commit }: Candidate, folder: string): Promise<void> {
  const inside = async (...args: string[]) => output(await plain(folder, [`--git-dir=${path.join(folder, '.git')}`, `--work-tree=${folder}`, ...args]));
  output(await plain(folder, ['init', '--quiet', folder]));
  await inside('fetch', '--quiet', '--no-tags', workspace, keptAs(commit));
  await inside('checkout', '--quiet', '--detach', commit);
}

/** Hands I to the target's repository. No branch points to it yet. */
export async function deliver(host: DisposableTarget, workspace: string, { commit }: Candidate): Promise<void> {
  await askGit(host.dir, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', workspace, keptAs(commit)]);
}

/** Whether Git's own objects are what the record says: from T to I one commit per change, each with that change and nothing else. */
export async function isAsBuilt(workspace: string, { base, method, members, tree, commit }: Candidate): Promise<boolean> {
  if (!members.length || members.at(-1)?.commit !== commit || ![base, tree, commit, ...members.flatMap((member) => [member.head, member.commit])].every((id) => COMMIT.test(id))) return false;
  if (await askGit(workspace, ['rev-parse', '--verify', `${commit}^{tree}`]) !== tree) return false;
  const steps = await Promise.all(members.map(async ({ head, commit: made }, index) => {
    const onto = members[index - 1]?.commit ?? base;
    const [found, parents, merged] = await Promise.all([
      askGit(workspace, ['rev-parse', '--verify', `${made}^{tree}`]), askGit(workspace, ['rev-list', '--parents', '-n', '1', made]), mergeTree(workspace, onto, head)
    ]);
    return 'tree' in merged && merged.tree === found && parents === [made, onto, ...(method === 'merge' ? [head] : [])].join(' ');
  }));
  return steps.every(Boolean);
}
