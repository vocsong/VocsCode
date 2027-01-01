/**
 * A disposable repository for the integration tests, with real Git: made here, marked, and thrown away. Inherited
 * `GIT_*` variables are cleared, so nothing reaches another repository.
 */
import { execFile, execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildCandidate, checkOut, DisposableTarget, type Candidate, type Change, type Method } from '../../src/main/integration/build';
import { Writer, type Evidence, type WriterDeps } from '../../src/main/integration/write';
import { ReviewStore } from '../../src/main/review/store';
import { createTempDirs } from './temp-dir';

export const tempDir = createTempDirs('vocs-exact-', { keep: 'all' });
export const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'
};
export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();

/** The same without blocking, so that tests side by side really are. */
const run = promisify(execFile);
const gitLater = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, encoding: 'utf8', env })).stdout.trim();

/** The reader has to know the format the writer saves. Two changes can each be right and wrong together. */
export const CHECK = `import { readFileSync } from 'node:fs';
const read = (name) => readFileSync(name, 'utf8').trim();
if (!read('reader.txt').split(' ').includes(read('writer.txt'))) process.exit(1);
`;

export async function world() {
  const dir = tempDir();
  const bare = path.join(dir, 'target.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '-q', '--bare', '-b', 'develop', bare);
  git(bare, 'config', 'vocs.disposable', 'true');
  git(dir, 'init', '-q', '-b', 'develop', work);
  /** Commits these files on `branch`, made from `from` if it is new, and sends it to the target's repository. */
  const commit = async (branch: string, files: Record<string, string>, from?: string): Promise<string> => {
    if (from) await gitLater(work, 'checkout', '-q', '-B', branch, from);
    else if (await gitLater(work, 'branch', '--show-current') !== branch) await gitLater(work, 'checkout', '-q', branch);
    for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(work, name), content);
    await gitLater(work, 'add', '.');
    await gitLater(work, 'commit', '-q', '-m', `${branch}: ${Object.keys(files).join(', ')}`);
    await gitLater(work, 'push', '-q', bare, `HEAD:refs/heads/${branch}`);
    return gitLater(work, 'rev-parse', 'HEAD');
  };
  const start = await commit('develop', { 'check.mjs': CHECK, 'reader.txt': 'v1\n', 'writer.txt': 'v1\n', 'other.txt': 'a\n' });
  const host = await DisposableTarget.open(bare);
  const workspace = path.join(dir, 'scratch');
  await fs.mkdir(workspace);
  let runs = 0;
  return {
    dir, bare, host, workspace, commit, start,
    tip: () => git(bare, 'rev-parse', 'refs/heads/develop'),
    change: async (branch: string, files: Record<string, string>): Promise<Change> => ({ id: branch, branch, title: `feat: ${branch}`, head: await commit(branch, files, start) }),
    build: (change: Change, method: Method = 'squash') => buildCandidate(host, workspace, { target: 'develop', change, method, checks: ['format'], author: { name: 'App', email: 'app@example.invalid' } }),
    /** What CI does: takes the commit, says which one it has, and runs the check in it. */
    test: async (candidate: Candidate): Promise<Evidence[]> => {
      const folder = path.join(dir, `run-${++runs}`);
      await fs.mkdir(folder);
      await checkOut(workspace, candidate, folder);
      let result: Evidence['result'] = 'passed';
      try { await run(process.execPath, ['check.mjs'], { cwd: folder, env }); } catch { result = 'failed'; }
      return [{ check: 'format', result, binding: { base: candidate.base, head: await gitLater(folder, 'rev-parse', 'HEAD') }, tests: { expected: 1, run: 1, skipped: 0, failed: result === 'passed' ? 0 : 1 } }];
    },
    /** An app with its own saved records. The same name again is the app after a restart. */
    writer: async (name = 'app', deps: Partial<WriterDeps> = {}) => {
      const store = new ReviewStore(path.join(dir, name));
      return { store, writer: await Writer.open(host, { store, now: () => 1000, refuses: () => undefined, ...deps }) };
    }
  };
}
export type World = Awaited<ReturnType<typeof world>>;
