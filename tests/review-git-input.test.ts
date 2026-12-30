/** Git commands that read nothing may be gone before their input is closed, which Linux and macOS report as an error. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { describeChange, ReviewCopies } from '../src/main/review/snapshot';
import { git } from './support/bots';

/** The commands whose input pipe breaks. */
const broken = vi.hoisted(() => ({ for: (_args: readonly string[]): boolean => false }));
vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
vi.mock('../src/main/harness/spawn', async (original) => {
  const real = await original<typeof import('../src/main/harness/spawn')>();
  return { ...real, spawnTool: (...args: Parameters<typeof real.spawnTool>) => {
    const child = real.spawnTool(...args);
    if (broken.for(args[1])) process.nextTick(() => child.stdin?.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
    return child;
  } };
});

const reads = (args: readonly string[]) => args.includes('cat-file') || args.includes('patch-id');
let dir: string;
let repo: string;
let [base, head] = ['', ''];
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-review-input-')));
  repo = path.join(dir, 'repo');
  await fs.mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  const commit = async (text: string) => { await fs.writeFile(path.join(repo, 'a.ts'), text); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'step'); return git(repo, 'rev-parse', 'HEAD'); };
  [base, head] = [await commit('one\n'), await commit('two\n')];
});
afterEach(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

it('takes no harm from a command that never read its input', async () => {
  broken.for = (args) => !reads(args);
  expect(await describeChange(repo, base, head)).toMatchObject({ changed: ['a.ts'], patchId: expect.stringMatching(/^[0-9a-f]{40}$/) });
  const copy = await new ReviewCopies(path.join(dir, 'data')).make({ id: 'rev_1', repo, outside: [repo], head, mergeBase: base, brief: 'x' });
  expect(await fs.readFile(path.join(copy.root, 'source/a.ts'), 'utf8')).toBe('two\n');
});

it('still holds a review when one that needs its input stops reading it', async () => {
  broken.for = reads;
  await expect(describeChange(repo, base, head)).rejects.toThrow('Git stopped reading this commit.');
});
