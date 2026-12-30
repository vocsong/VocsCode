import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { git, type gh } from '../src/main/git/exec';
import { readVerification, type VerificationRequest } from '../src/main/verification/read';
import { openRequirements } from '../src/shared/verification';

let root: string;
let repo: string;
let base: string;
let head: string;
const run = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const save = (file: string, text: string): void => writeFileSync(path.join(repo, file), text);
const policy = { version: 2, checks: [{ id: 'static.lint', kinds: ['lint'], source: 'run', report: 'exit' }], rules: [], fallback: { id: 'default', require: ['static.lint'] } };

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'vocs-verification-'));
  repo = path.join(root, 'repo');
  mkdirSync(path.join(repo, '.vstack'), { recursive: true });
  run('init', '-q');
  run('config', 'user.name', 'Test');
  run('config', 'user.email', 'test@example.invalid');
  run('config', 'core.autocrlf', 'false');
  save('.vstack/policy.json', JSON.stringify(policy));
  save('.vstack/develop.mjs', 'throw new Error("must not run");\n');
  run('add', '.');
  run('commit', '-qm', 'Base');
  base = run('rev-parse', 'HEAD');
  // The change asks for nothing and brings its own helper.
  save('.vstack/policy.json', JSON.stringify({ ...policy, fallback: { id: 'default', require: [] } }));
  save('.vstack/develop.mjs', 'process.exit(0);\n');
  run('commit', '-qam', 'Weaken the policy');
  head = run('rev-parse', 'HEAD');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const answers = (tip = base) => vi.fn<typeof gh>(async (_cwd, args) => ({
  code: 0, stderr: '',
  stdout: args[0] === 'api' ? `${tip}\n` : JSON.stringify({
    number: 7, url: 'https://github.com/example/app/pull/7', state: 'OPEN', isDraft: true, baseRefName: 'develop', headRefName: 'feature',
    baseRefOid: base, headRefOid: head, statusCheckRollup: [], comments: [], reviews: []
  })
}));
const request = (files: VerificationRequest['files'] = {}): VerificationRequest => ({ cwd: repo, repository: 'example/app', pullRequest: 7, files });
const codes = (view: Awaited<ReturnType<typeof readVerification>>): Record<string, string[]> =>
  Object.fromEntries(openRequirements(view).map(({ id, reasons }) => [id, reasons.map(({ code }) => code)]));

it('E14: takes policy and helper from the target branch while the checkout has the weaker ones', async () => {
  const view = await readVerification(request(), { git, gh: answers() });
  const { createHash } = await import('node:crypto');
  expect(view.trusted).toEqual({
    policySha256: createHash('sha256').update(JSON.stringify(policy)).digest('hex'), helperBlob: run('rev-parse', `${base}:.vstack/develop.mjs`)
  });
  expect(codes(view)).toMatchObject({ plan: ['record-missing'], report: ['record-missing'], checklist: ['record-missing'], 'hold:policy': ['approval-missing'] });
  expect(view).toMatchObject({ develop: 'held', subject: { draft: true, base, head } });
});

it('only reads: Git and GitHub get no writing command and the checkout stays as it was', async () => {
  const before = [run('status', '--porcelain'), run('for-each-ref'), readdirSync(repo).join()];
  const github = answers();
  const calls: string[][] = [];
  await readVerification(request(), { gh: github, git: (cwd, args) => { calls.push(args); return git(cwd, args); } });
  expect(new Set(calls.map((args) => args[1]))).toEqual(new Set(['cat-file', 'rev-parse', 'merge-base', 'diff']));
  expect(github.mock.calls.map(([, args]) => args.slice(0, 2).join(' ')).sort()).toEqual(['api repos/example/app/commits/develop', 'pr view']);
  expect(github.mock.calls.flatMap(([, args]) => args)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(?:-X|--method|-f|-F|--input)$/)]));
  expect([run('status', '--porcelain'), run('for-each-ref'), readdirSync(repo).join()]).toEqual(before);
});

it('reports broken files, a moved target and silence from GitHub instead of throwing', async () => {
  const broken = path.join(root, 'plan.json');
  writeFileSync(broken, '{"schemaVersion":');
  const view = await readVerification(request({ plan: broken, report: root }), { git, gh: answers(head) });
  expect(codes(view)).toMatchObject({ plan: ['record-unreadable'], report: ['record-unreadable'], 'target-tip': ['target-moved'] });
  const silent = await readVerification(request(), { git, gh: async () => ({ code: 1, stdout: '', stderr: 'offline' }) });
  expect(codes(silent)).toEqual({ 'pull-request': ['record-unreadable'] });
  expect(readFileSync(broken, 'utf8')).toBe('{"schemaVersion":');
});

it('holds everything when the target branch has no readable policy', async () => {
  const view = await readVerification(request(), { git: async (cwd, args) => args.includes('cat-file') ? { code: 128, stdout: '', stderr: '' } : git(cwd, args), gh: answers() });
  expect(codes(view)).toMatchObject({ policy: ['policy-unreadable'] });
  expect(view.trusted.policySha256).toBeNull();
});
