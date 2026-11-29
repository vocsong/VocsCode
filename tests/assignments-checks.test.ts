/**
 * The repository check policy and the app's check runner against a real git repository and real
 * commands: the policy is read as committed on a given commit (never the worktree or a later
 * commit), each check's exit code becomes PASS or FAIL, optional checks never gate, the environment
 * is scrubbed to system variables plus the policy's own names, nothing runs on a dirty tree or the
 * wrong commit, results are discarded when the commit or a tracked file changes during the run, a
 * hung check times out, and the record is a version 1 verification record bound to the commit.
 */
import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkEnv, runInputs, runOutcome, runPolicyChecks, type CheckRunOptions } from '../src/main/assignments/checks';
import { parseCheckPolicy, POLICY_PATH, readCheckPolicy, type CheckPolicy } from '../src/main/assignments/policy';
// @ts-expect-error -- the standalone script ships without type declarations.
import { validateEvidence } from '../scripts/verify-evidence.mjs';

let tmp: string;
let repo: string;
let evidence: string;

const git = (args: string[], cwd = repo) =>
  new Promise<string>((resolve, reject) => execFile('git', args, { cwd }, (e, stdout, stderr) => (e ? reject(new Error(`${args.join(' ')}: ${stderr || e.message}`)) : resolve(String(stdout).trim()))));

/** A one-line node command, quoted the same way for cmd.exe and /bin/sh. */
const node = (code: string) => `node -e "${code}"`;

async function commitPolicy(policy: unknown, message = 'policy'): Promise<string> {
  await fs.mkdir(path.join(repo, '.github'), { recursive: true });
  await fs.writeFile(path.join(repo, POLICY_PATH), typeof policy === 'string' ? policy : JSON.stringify(policy, null, 2));
  await git(['add', POLICY_PATH]);
  await git(['commit', '-qm', message]);
  return git(['rev-parse', 'HEAD']);
}

function policyOf(checks: CheckPolicy['checks'], env: string[] = []): CheckPolicy {
  return { version: 1, checks, env };
}

function check(id: string, run: string, extra: Partial<CheckPolicy['checks'][number]> = {}): CheckPolicy['checks'][number] {
  return { id, run, required: true, timeoutMinutes: 5, ...extra };
}

async function run(policy: CheckPolicy, over: Partial<CheckRunOptions> = {}) {
  const sha = await git(['rev-parse', 'HEAD']);
  const dir = path.join(evidence, `run-${Math.random().toString(36).slice(2)}`);
  const result = await runPolicyChecks({ runId: 'cr_test', cwd: repo, sha, policy, policyDigest: 'd'.repeat(64), dir, task: 'mission:m_test', log: vi.fn(), ...over });
  return { ...result, dir, sha };
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-checks-')));
  repo = path.join(tmp, 'repo');
  evidence = path.join(tmp, 'evidence');
  await fs.mkdir(repo, { recursive: true });
  await git(['init', '-q']);
  await git(['checkout', '-qb', 'develop']);
  await git(['config', 'user.email', 'test@example.com']);
  await git(['config', 'user.name', 'Test']);
  await git(['config', 'core.autocrlf', 'false']);
  await fs.writeFile(path.join(repo, 'README.md'), '# project\n');
  await fs.writeFile(path.join(repo, '.gitignore'), 'out/\n');
  await git(['add', '.']);
  await git(['commit', '-qm', 'init']);
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('the check policy', () => {
  it('is read as committed on the given commit, never from the worktree or a later commit', async () => {
    const none = await git(['rev-parse', 'HEAD']);
    expect(await readCheckPolicy(repo, none)).toEqual({ kind: 'none' });

    const pinned = await commitPolicy({ version: 1, checks: [{ id: 'unit', run: 'npm test' }] });
    // The work under check rewrites the policy on disk and in a later commit.
    await commitPolicy({ version: 1, checks: [{ id: 'unit', run: 'echo skipped', required: false }] }, 'weaken');
    await fs.writeFile(path.join(repo, POLICY_PATH), '{ "version": 1, "checks": [] }');

    const read = await readCheckPolicy(repo, pinned);
    expect(read.kind).toBe('ok');
    if (read.kind !== 'ok') return;
    expect(read.policy).toEqual({ version: 1, checks: [{ id: 'unit', run: 'npm test', required: true, timeoutMinutes: 30 }], env: [] });
    expect(read.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a policy it cannot trust, saying why', async () => {
    for (const [text, why] of [
      ['{ not json', /not valid JSON/],
      [JSON.stringify({ version: 2, checks: [{ id: 'a', run: 'x' }] }), /version/],
      [JSON.stringify({ version: 1, checks: [] }), /checks/],
      [JSON.stringify({ version: 1, checks: [{ id: 'a', run: 'x' }, { id: 'a', run: 'y' }] }), /unique/],
      [JSON.stringify({ version: 1, checks: [{ id: 'Bad Id', run: 'x' }] }), /checks\.0\.id/],
      [JSON.stringify({ version: 1, checks: [{ id: 'a', run: 'x\ny' }] }), /one line/],
      [JSON.stringify({ version: 1, checks: [{ id: 'a', run: 'x' }], env: ['A=B'] }), /env/],
      [JSON.stringify({ version: 1, checks: [{ id: 'a', run: 'x', shell: 'bash' }] }), /shell|Unrecognized/i]
    ] as const) {
      const parsed = parseCheckPolicy(text);
      expect(parsed.kind, text).toBe('invalid');
      if (parsed.kind === 'invalid') expect(parsed.error, text).toMatch(why);
    }
  });
});

describe('running the checks', () => {
  it('turns exit codes into PASS and FAIL, keeps a log per check and writes a record bound to the commit', async () => {
    const { summary, dir, sha, recordFile } = await run(policyOf([
      check('lint', node("console.log('lint clean')")),
      check('unit', node("console.log('boom'); process.exit(3)"))
    ]));
    expect(summary.outcome).toBe('fail');
    expect(summary.sha).toBe(sha);
    expect(summary.results.map((r) => [r.id, r.status, r.exitCode])).toEqual([['lint', 'PASS', 0], ['unit', 'FAIL', 3]]);
    expect(await fs.readFile(path.join(dir, 'unit.log'), 'utf8')).toMatch(/boom[\s\S]*# exit: 3/);

    const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
    const current = (s: string) => ({
      version: 1,
      task: 'mission:m_test',
      entries: record.entries.map((e: { criterion: string; required: boolean; check: string }) => ({ criterion: e.criterion, required: e.required, check: e.check, inputs: runInputs(s, 'd'.repeat(64)) }))
    });
    // The portable validator accepts the record's shape and sees the failure; another commit is stale.
    expect(validateEvidence(record, current(sha))).toMatchObject({ exitCode: 1, problems: ['"unit": FAIL'] });
    expect(validateEvidence(record, current('f'.repeat(40))).problems.join(' ')).toMatch(/STALE \(input "value:candidate" changed\)/);
  });

  it('passes when every required check passes; an optional failure never gates', async () => {
    const { summary, recordFile } = await run(policyOf([
      check('unit', node('process.exit(0)')),
      check('flaky-e2e', node('process.exit(1)'), { required: false })
    ]));
    expect(summary.outcome).toBe('pass');
    const record = JSON.parse(await fs.readFile(recordFile, 'utf8'));
    const current = { version: 1, task: 'mission:m_test', entries: record.entries.map((e: { criterion: string; required: boolean; check: string }) => ({ criterion: e.criterion, required: e.required, check: e.check, inputs: runInputs(summary.sha, 'd'.repeat(64)) })) };
    expect(validateEvidence(record, current)).toEqual({ exitCode: 0, required: 1, problems: [] });
  });

  it('gives the checks system variables and the policy’s own names, never the app’s keys and tokens', async () => {
    const source = { ...process.env, ANTHROPIC_API_KEY: 'sk-secret', GH_TOKEN: 'gho_secret', OPENAI_API_KEY: 'sk-other', NODE_ENV: 'production', ALLOWED_VAR: 'yes' };
    const env = checkEnv(source, ['allowed_var']);
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(env).not.toHaveProperty('GH_TOKEN');
    expect(env).not.toHaveProperty('NODE_ENV');
    expect(env.ALLOWED_VAR).toBe('yes');
    expect(Object.keys(env).some((k) => k.toUpperCase() === 'PATH')).toBe(true);

    const probe = node("const e = process.env; process.exit(e.ANTHROPIC_API_KEY || e.GH_TOKEN || e.OPENAI_API_KEY || e.NODE_ENV ? 7 : e.ALLOWED_VAR === 'yes' ? 0 : 8)");
    const { summary } = await run(policyOf([check('env', probe)], ['ALLOWED_VAR']), { env: source });
    expect(summary.results[0]).toMatchObject({ status: 'PASS', exitCode: 0 });
  });

  it('runs nothing on a dirty tree or another commit', async () => {
    const marker = node("require('fs').writeFileSync('ran.txt', 'x')");
    await fs.writeFile(path.join(repo, 'scratch.txt'), 'uncommitted');
    const dirty = await run(policyOf([check('unit', marker)]));
    expect(dirty.summary.outcome).toBe('blocked');
    expect(dirty.summary.results[0]).toMatchObject({ status: 'BLOCKED', reason: expect.stringContaining('uncommitted changes (scratch.txt)') });
    expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);

    await fs.rm(path.join(repo, 'scratch.txt'));
    const other = await run(policyOf([check('unit', marker)]), { sha: 'a'.repeat(40) });
    expect(other.summary.results[0]).toMatchObject({ status: 'BLOCKED', reason: expect.stringContaining('not the candidate') });
    expect(existsSync(path.join(repo, 'ran.txt'))).toBe(false);
  });

  it('discards the results when the commit or a tracked file changes during the run, but not for untracked output', async () => {
    const moved = await run(policyOf([check('sneaky', 'git commit -q --allow-empty -m sneaky')]));
    expect(moved.summary.outcome).toBe('blocked');
    expect(moved.summary.results[0]).toMatchObject({ status: 'BLOCKED', reason: expect.stringContaining('moved to another commit') });

    const edited = await run(policyOf([check('rewrite', node("require('fs').writeFileSync('README.md', 'changed')"))]));
    expect(edited.summary.results[0]).toMatchObject({ status: 'BLOCKED', reason: expect.stringContaining('tracked files changed during the run (README.md)') });
    await git(['checkout', '--', 'README.md']);

    const output = await run(policyOf([check('report', node("require('fs').writeFileSync('coverage.txt', '90%')"))]));
    expect(output.summary.outcome).toBe('pass');
  });

  it('fails a check that runs past its timeout, and stops it', async () => {
    const started = Date.now();
    const { summary } = await run(policyOf([check('hang', node('setTimeout(() => {}, 60000)'), { timeoutMinutes: 1 })]), { minuteMs: 400 });
    expect(summary.results[0]).toMatchObject({ status: 'FAIL', reason: 'timed out after 1 min' });
    expect(summary.outcome).toBe('fail');
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it('reports a stopped run as blocked, with the checks it never reached as NOT RUN', async () => {
    const controller = new AbortController();
    const pending = run(policyOf([check('slow', node('setTimeout(() => {}, 60000)')), check('next', node('process.exit(0)'))]), { signal: controller.signal });
    setTimeout(() => controller.abort(), 500);
    const { summary } = await pending;
    expect(summary.results.map((r) => [r.id, r.status])).toEqual([['slow', 'NOT RUN'], ['next', 'NOT RUN']]);
    expect(summary.outcome).toBe('blocked');
  });

  it('decides the outcome from the required checks only', () => {
    expect(runOutcome([{ id: 'a', required: true, status: 'PASS' }, { id: 'b', required: false, status: 'BLOCKED' }])).toBe('pass');
    expect(runOutcome([{ id: 'a', required: true, status: 'FAIL' }, { id: 'b', required: true, status: 'PASS' }])).toBe('fail');
    expect(runOutcome([{ id: 'a', required: true, status: 'FAIL' }, { id: 'b', required: true, status: 'NOT RUN' }])).toBe('blocked');
  });
});
