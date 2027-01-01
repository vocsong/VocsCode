/**
 * The world around the review code, as the simulation has it: files, Git and the reviewers' copies, all in memory.
 * Nothing in here answers by itself. Each answer waits until the scheduler picks it, so the order is the scheduler's.
 * Import this before the code under test: it takes the place of the real modules.
 */
import path from 'node:path';
import { vi } from 'vitest';
import type { CopyRequest, ReviewCopy } from '../../../src/main/review/snapshot';

export const PROFILE = path.join(path.parse(process.cwd()).root, 'simulated', 'profile');
export const ROOT = path.join(path.parse(process.cwd()).root, 'simulated', 'project');
const BASE = 'b'.repeat(40);

/** One run of the app. Once it is dead, nothing it was waiting for ever comes back to it. */
export interface AppRun { dead: boolean }
/** Where a job's branch is. `commits` counts its commits, `sound`: nothing is wrong with the last one. */
export interface Branch { commits: number; sound: boolean }

export interface Outside {
  app: AppRun;
  files: Map<string, string>;
  branches: Branch[];
  /** The commit each review copy was made of. */
  copies: Map<string, ReviewCopy & { head: string }>;
  /** Waits for its turn. Undefined while the stage is set: then everything happens at once. */
  turn?: ((label: string) => Promise<unknown>) | undefined;
}
let outside: Outside | undefined;
export const use = (next: Outside | undefined): void => { outside = next; };
const now = (): Outside => { if (!outside) throw new Error('No simulation is running.'); return outside; };
const gone = () => new Promise<never>(() => undefined);

/** Something that is only looked up. It sees what is there when its turn comes. */
export async function look<T>(label: string, read: () => T): Promise<T> {
  const { app, turn } = now();
  await turn?.(label);
  return app.dead ? gone() : read();
}
/** Something that changes the world, and says so later. The app can close in between, and then never hears that it happened. */
export async function act<T>(label: string, change: () => T): Promise<T> {
  const done = await look(label, change);
  return look(`${label}, answer`, () => done);
}

export const branchName = (job: number): string => `job-${job}`;
export const folderOf = (job: number): string => path.join(ROOT, branchName(job));
/** Names the job and how many commits it has. */
export const commitOf = (job: number, commits: number): string => `${job + 1}${String(commits).padStart(3, '0')}`.padEnd(40, 'c');
export const headOf = (job: number): string => commitOf(job, now().branches[job]?.commits ?? 0);
/** Only this commit has it, so a report that names it can be about no other. */
export const fileIn = (commit: string): string => `only-in-${commit.slice(0, 4)}.js`;

const isOurs = (file: unknown): file is string => typeof file === 'string' && file.startsWith(PROFILE);
const missing = (file: string) => Object.assign(new Error(`ENOENT: ${path.basename(file)}`), { code: 'ENOENT' });
const contents = (file: string): string => { const text = now().files.get(file); if (text === undefined) throw missing(file); return text; };
const nameOf = (file: string): string => path.relative(PROFILE, file).replaceAll('\\', '/').replace(/[0-9a-f]{64}/, 'report');

vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  const promises = {
    ...real.promises,
    readFile: (file: string, ...rest: never[]) => isOurs(file) ? look(`disk: read ${nameOf(file)}`, () => contents(file)) : real.promises.readFile(file, ...rest)
  };
  const readFileSync = (file: string, ...rest: never[]) => isOurs(file) ? contents(file) : real.readFileSync(file, ...rest);
  return { ...real, promises, readFileSync, default: { ...real, promises, readFileSync } };
});
vi.mock('../../../src/main/util/fs', async (original) => {
  const write = (file: string, text: string) => act(`disk: save ${nameOf(file)}`, () => { now().files.set(file, text); });
  return { ...await original<object>(), writeJson: (file: string, data: unknown) => write(file, JSON.stringify(data)), writeText: write, exists: (file: string) => look(`disk: find ${nameOf(file)}`, () => now().files.has(file)) };
});

function answer(cwd: string, asked: readonly string[]): string | undefined {
  const args = asked.filter((arg) => !arg.startsWith('--'));
  const jobs = now().branches.map((_, job) => job);
  if (args[0] === 'remote') return '';
  if (args[0] === 'rev-parse') {
    const ref = args.at(-1)?.replace('^{commit}', '') ?? '';
    const job = jobs.find((at) => ref === 'HEAD' ? cwd === folderOf(at) : ref === `refs/heads/${branchName(at)}`);
    return job !== undefined ? headOf(job) : ref === 'refs/heads/develop' ? BASE : undefined;
  }
  if (args[0] === 'merge-base') {
    const [, one = '', other = ''] = args;
    // The commits of a job are one line on top of the base.
    return asked.includes('--is-ancestor') ? one === BASE || one[0] === other[0] && one <= other ? '' : undefined : BASE;
  }
  return undefined;
}
vi.mock('../../../src/main/git/exec', async (original) => ({
  ...await original<object>(),
  git: (cwd: string, args: string[]) => look(`git: ${args.filter((arg) => !arg.startsWith('--') || arg === '--is-ancestor').map((arg) => arg.replace('^{commit}', '').slice(0, 24)).join(' ')}`, () => {
    const stdout = answer(cwd, args);
    return { code: stdout === undefined ? 1 : 0, stdout: stdout ?? '', stderr: '' };
  })
}));
vi.mock('../../../src/main/bots/worktrees', async (original) => ({
  ...await original<object>(), checkoutState: (cwd: string) => look(`git: status ${path.basename(cwd)}`, () => ({ changed: [], ignored: [], midOperation: false }))
}));
vi.mock('../../../src/main/review/snapshot', async (original) => ({
  ...await original<object>(),
  changedFiles: (_root: string, _from: string, to: string) => look('git: changed files', () => [fileIn(to)]),
  describeChange: (_root: string, _base: string, head: string) => look('git: describe the change', () => ({ changed: [fileIn(head)], patchId: head, rulesDigest: 'rules' })),
  ReviewCopies: class {
    make({ id, head }: CopyRequest) {
      return act('copy: make', () => {
        const copy = { id, root: path.join(PROFILE, 'review-copies', id), manifest: `copy of ${head}`, input: new Set<string>(), source: new Set([fileIn(head)]), changed: [fileIn(head)], limitations: [], head };
        now().copies.set(id, copy);
        return copy;
      });
    }
    open(id: string, manifest: string | undefined) { return look('copy: open', () => { const copy = now().copies.get(id); return copy?.manifest === manifest ? copy : undefined; }); }
    changed() { return look('copy: compare', () => undefined); }
    remove(id: string) { return look('copy: remove', () => { now().copies.delete(id); }); }
    async clear(ids: readonly string[]) { for (const id of ids) if (now().copies.has(id)) await this.remove(id); }
  }
}));
vi.mock('../../../src/main/review/harnesses', () => {
  const claude = { settings: async () => ({}), sendsTo: async () => ({ name: 'Anthropic', route: 'https://api.anthropic.com' }), gate: () => ({}) };
  return { REVIEWERS: { claude } };
});

/** Ids are counted instead of drawn, so that the same order gives the same run to the last letter. */
let ids = 0;
export const countAgain = (): void => { ids = 0; };
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  const randomBytes = (size: number) => Buffer.from((++ids).toString(16).padStart(size * 2, '0'), 'hex');
  return { ...real, randomBytes, default: { ...real, randomBytes } };
});
