/**
 * Issue→PR's view of GitHub CI: reading a PR's head, draft state and checks through a fake `gh` on
 * PATH (including its pending/failure exit codes and "no checks reported"), marking a draft ready,
 * and what one reading means for the commit the mission pushed.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ciVerdict, markPrReady, readPrCi, type PrCheck } from '../src/main/mission-mode/ci';
import { clearWhichCache } from '../src/main/runtime';

const isWin = process.platform === 'win32';
const URL = 'https://github.com/acme/repo/pull/7';
const HEAD = 'a'.repeat(40);

/** Answers from $GH_CI (a JSON file): view, checks, required, ready; logs every call to $GH_LOG. */
const GH_SCRIPT = `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.GH_LOG, JSON.stringify(args) + '\\n');
const plan = JSON.parse(readFileSync(process.env.GH_CI, 'utf8'));
const answer = (a) => { if (a.stdout) process.stdout.write(a.stdout); if (a.stderr) process.stderr.write(a.stderr); process.exit(a.code ?? 0); };
if (args[0] === 'pr' && args[1] === 'view') answer(plan.view);
else if (args[0] === 'pr' && args[1] === 'checks') answer(args.includes('--required') ? plan.required : plan.checks);
else if (args[0] === 'pr' && args[1] === 'ready') answer(plan.ready ?? {});
else process.exit(2);
`;

let tmp: string;
let plan: string;
let log: string;
let oldPath: string | undefined;

async function setPlan(p: Record<string, { stdout?: string; stderr?: string; code?: number }>): Promise<void> {
  await fs.writeFile(plan, JSON.stringify(p));
}
const calls = async () => (await fs.readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
const view = (over: Record<string, unknown> = {}) => ({ stdout: JSON.stringify({ headRefOid: HEAD, isDraft: true, state: 'OPEN', mergeCommit: null, ...over }) });
const checks = (list: { name: string; bucket: string; link?: string }[], code = 0) => ({ stdout: JSON.stringify(list), code });

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-mission-ci-')));
  const bin = path.join(tmp, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'gh.mjs'), GH_SCRIPT);
  if (isWin) await fs.writeFile(path.join(bin, 'gh.cmd'), `@"${process.execPath}" "%~dp0gh.mjs" %*\r\n`);
  else {
    await fs.writeFile(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gh.mjs" "$@"\n`);
    await fs.chmod(path.join(bin, 'gh'), 0o755);
  }
  plan = path.join(tmp, 'plan.json');
  log = path.join(tmp, 'gh.log');
  oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ''}`;
  process.env.GH_CI = plan;
  process.env.GH_LOG = log;
  clearWhichCache();
});

afterAll(async () => {
  process.env.PATH = oldPath;
  delete process.env.GH_CI;
  delete process.env.GH_LOG;
  clearWhichCache();
  await fs.rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  await fs.writeFile(log, '');
});

describe('reading a PR’s CI', () => {
  it('reads the head, draft state and checks, marking which ones the base branch requires', async () => {
    await setPlan({
      view: view(),
      // gh exits 8 while checks are pending; the JSON is what counts.
      checks: checks([{ name: 'unit', bucket: 'pass', link: 'https://ci/1' }, { name: 'e2e', bucket: 'pending' }, { name: 'lint', bucket: 'fail' }], 8),
      required: checks([{ name: 'unit', bucket: 'pass' }, { name: 'e2e', bucket: 'pending' }], 8)
    });
    const status = await readPrCi(tmp, URL);
    expect(status).toEqual({
      ok: true, head: HEAD, draft: true, state: 'OPEN',
      checks: [{ name: 'unit', bucket: 'pass', required: true, link: 'https://ci/1' }, { name: 'e2e', bucket: 'pending', required: true }, { name: 'lint', bucket: 'fail', required: false }]
    });
    expect(await calls()).toEqual([
      ['pr', 'view', URL, '--json', 'headRefOid,isDraft,state,mergeCommit'],
      ['pr', 'checks', URL, '--json', 'name,bucket,link'],
      ['pr', 'checks', URL, '--required', '--json', 'name,bucket,link']
    ]);
  });

  it('treats "no checks reported" as no checks, and reports the merge commit of a merged PR', async () => {
    await setPlan({
      view: view({ state: 'MERGED', isDraft: false, mergeCommit: { oid: 'b'.repeat(40) } }),
      checks: { stderr: "no checks reported on the 'mission/x' branch", code: 1 },
      required: { stderr: "no required checks reported on the 'mission/x' branch", code: 1 }
    });
    expect(await readPrCi(tmp, URL)).toEqual({ ok: true, head: HEAD, draft: false, state: 'MERGED', checks: [], mergeSha: 'b'.repeat(40) });
  });

  it('fails readably on an unreadable answer and refuses a link that is not a GitHub PR', async () => {
    await setPlan({ view: { stderr: 'HTTP 404: Not Found', code: 1 } });
    expect(await readPrCi(tmp, URL)).toEqual({ ok: false, error: 'gh pr view failed: HTTP 404: Not Found' });
    await setPlan({ view: view(), checks: { stdout: 'not json', code: 1 }, required: checks([]) });
    expect(await readPrCi(tmp, URL)).toMatchObject({ ok: false, error: expect.stringMatching(/^gh pr checks failed/) });
    expect(await readPrCi(tmp, 'https://github.com/acme/repo/pull/7; rm -rf /')).toEqual({ ok: false, error: 'Invalid PR link.' });
  });

  it('marks a draft ready, and counts an already-ready PR as done', async () => {
    await setPlan({ ready: {} });
    expect(await markPrReady(tmp, URL)).toEqual({ ok: true });
    expect((await calls()).at(-1)).toEqual(['pr', 'ready', URL]);
    await setPlan({ ready: { stderr: 'pull request #7 is already "ready for review"', code: 1 } });
    expect(await markPrReady(tmp, URL)).toEqual({ ok: true });
    await setPlan({ ready: { stderr: 'GraphQL: Resource not accessible by integration', code: 1 } });
    expect(await markPrReady(tmp, URL)).toEqual({ ok: false, error: 'gh pr ready failed: GraphQL: Resource not accessible by integration' });
  });
});

describe('what a reading means', () => {
  const status = (checksList: PrCheck[], over: Partial<{ head: string; state: 'OPEN' | 'CLOSED' | 'MERGED' }> = {}) => ({ ok: true as const, head: HEAD, draft: true, state: 'OPEN' as const, checks: checksList, ...over });
  const c = (name: string, bucket: PrCheck['bucket'], required = false): PrCheck => ({ name, bucket, required });

  it('gates on the required checks only, or on every check when none is required', () => {
    expect(ciVerdict(status([c('unit', 'pass', true), c('flaky', 'fail')]), HEAD, 0, 1000)).toMatchObject({ kind: 'pass', noChecks: false });
    expect(ciVerdict(status([c('unit', 'pending', true), c('lint', 'pass')]), HEAD, 0, 1000)).toEqual({ kind: 'pending' });
    expect(ciVerdict(status([c('unit', 'pass'), c('lint', 'fail')]), HEAD, 0, 1000)).toMatchObject({ kind: 'fail', failed: [c('lint', 'fail')] });
    expect(ciVerdict(status([c('unit', 'cancel', true)]), HEAD, 0, 1000)).toMatchObject({ kind: 'fail' });
    expect(ciVerdict(status([c('docs', 'skipping', true), c('unit', 'pass', true)]), HEAD, 0, 1000)).toMatchObject({ kind: 'pass' });
  });

  it('waits a grace period for a PR with no checks, then lets it through', () => {
    expect(ciVerdict(status([]), HEAD, 999, 1000)).toEqual({ kind: 'pending' });
    expect(ciVerdict(status([]), HEAD, 1000, 1000)).toEqual({ kind: 'pass', gate: [], noChecks: true });
  });

  it('stops when the PR head is not the commit the mission pushed, or the PR is no longer open', () => {
    expect(ciVerdict(status([c('unit', 'pass', true)], { head: 'c'.repeat(40) }), HEAD, 0, 1000)).toEqual({ kind: 'moved', head: 'c'.repeat(40) });
    expect(ciVerdict(status([], { state: 'MERGED' }), HEAD, 0, 1000)).toEqual({ kind: 'closed' });
  });
});
