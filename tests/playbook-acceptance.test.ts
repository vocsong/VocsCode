/**
 * Offline acceptance for the Builder → Lead → merge → cleanup contract. The test writes
 * verification and review records as stand-ins for the Lead and reviewers.
 * Not covered: real model behavior, harness wake semantics (Pi extension or Claude
 * notifications), GitHub's real API or branch protection, the fact that required CI
 * status isn't gated by readiness, or Windows-only process cases beyond the Builder
 * lifecycle tests.
 * A live or post-merge smoke must take a real harness Builder on a real PR through
 * readiness and merge.
 */
import { execFile, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';

const rootDir = path.resolve(import.meta.dirname, '..');
const fixtures = path.join(import.meta.dirname, 'fixtures/playbook-acceptance');
const builders = path.join(rootDir, 'resources/skills/vcore/scripts/builders.mjs');
const script = (name: string) => path.join(rootDir, 'scripts', `${name}.mjs`);
const ids = ['extra', 'feature', 'stable'];
const preflight = ['pr', 'view', '12', '--json', 'headRefOid,baseRefOid,baseRefName,state,isDraft'];
const reread = ['pr', 'view', '12', '--json', 'headRefOid'];
const readback = ['pr', 'view', '12', '--json', 'state,mergedAt,mergeCommit,headRefOid,mergeStateStatus,autoMergeRequest'];
const mergedList = (branch: string) => ['pr', 'list', '--head', branch, '--state', 'merged', '--json',
  'headRefOid,mergedAt,baseRefName,headRepositoryOwner,isCrossRepository'];
const openList = (branch: string) => ['pr', 'list', '--state', 'open', '--base', branch, '--limit', '1', '--json', 'number'];
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const checkCommand = (id: string) => `node scripts/acceptance-check.mjs ${id}`;
const inputFor = (id: string) => id === 'stable' ? 'stable.txt' : 'feature.txt';
const task = 'offline acceptance';
const ts = '2026-11-30T00:00:00Z';

type Input = { criterion: string; required: boolean; check: string; inputs: { id: string; sha256: string }[] };
type Proof = Input & { status: string; evidenceRefs: string[] };
type Plan = { checks: { id: string; required: boolean; command: string }[] };
type Reply = [string[], unknown, number?];

const teardown: (() => void)[] = [];
function runTeardown(steps: (() => void)[]) {
  let firstFailure: { error: unknown } | undefined;
  for (const clean of steps) {
    try {
      clean();
    } catch (error) {
      firstFailure ??= { error };
    }
  }
  if (firstFailure) throw firstFailure.error;
}
afterEach(() => runTeardown(teardown.splice(0).reverse()));

let comparedWindowsEnvironment = false;

function scenario() {
  let root = mkdtempSync(path.join(tmpdir(), 'playbook acceptance '));
  teardown.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  root = realpathSync.native(root);
  const repo = path.join(root, 'repo');
  const origin = path.join(root, 'origin.git');
  const state = path.join(repo, '.vocs-code', 'playbooks');
  const callsFile = path.join(root, 'calls.jsonl');
  const repliesFile = path.join(root, 'replies.json');
  const config = path.join(root, 'empty.gitconfig');
  writeFileSync(config, '');
  const fakeGh = path.join(fixtures, 'fake-gh.cjs');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|systemdrive)$/i.test(key) ||
      // Preserve the Windows profile, platform and module-discovery environment for PowerShell/CIM.
      // Do not pass host Node preload options, Git configuration or credentials to the fixture.
      (process.platform === 'win32' && /^(allusersprofile|appdata|commonprogramfiles(\(x86\)|w6432)?|computername|homedrive|homepath|localappdata|logonserver|number_of_processors|os|processor_(architecture|architew6432|identifier|level|revision)|programdata|programfiles(\(x86\)|w6432)?|programw6432|psmodulepath|public|sessionname|userdomain(_roamingprofile)?|username)$/i.test(key)))),
    LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config, GIT_ALLOW_PROTOCOL: 'file',
    VOCS_READINESS_GH: fakeGh, VOCS_BUILDERS_GH_SCRIPT: fakeGh,
    TEST_GH_CALLS: callsFile, TEST_GH_REPLIES: repliesFile,
    TEST_GH_HANDLER: path.join(fixtures, 'merge-handler.cjs'),
  };
  const options = { cwd: repo, env, windowsHide: true, encoding: 'utf8' as const, timeout: 15_000 };
  function run(cwd: string, command: string, args: string[], exit = 0, input?: string) {
    const result = spawnSync(command, args, { ...options, cwd, input });
    if (process.platform === 'win32' && !comparedWindowsEnvironment && result.stderr?.includes('Windows process query failed (ETIMEDOUT)')) {
      comparedWindowsEnvironment = true;
      const query = `$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Filter 'ProcessId=${process.pid}' | ForEach-Object { $_.CreationDate.ToUniversalTime().Ticks }`;
      const hasIdentity = (extra: [string, string | undefined][]) => {
        const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], {
          ...options, cwd, env: { ...env, ...Object.fromEntries(extra), LC_ALL: 'C', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' }, timeout: 8_000
        });
        return probe.status === 0 && /^\d+$/.test(probe.stdout?.trim() ?? '');
      };
      const existing = new Set(Object.keys(env).map((key) => key.toLowerCase()));
      let extra = Object.entries(process.env).filter(([key]) => !existing.has(key.toLowerCase()));
      if (hasIdentity(extra)) {
        for (let size = Math.ceil(extra.length / 2); size > 0; size = size === 1 ? 0 : Math.ceil(size / 2)) {
          for (let offset = 0; offset < extra.length;) {
            const candidate = [...extra.slice(0, offset), ...extra.slice(offset + size)];
            if (hasIdentity(candidate)) extra = candidate;
            else offset += size;
          }
        }
        console.warn(`Additional variables required by Windows CIM: ${extra.map(([key]) => key).join(', ')}`);
      } else console.warn('Windows CIM failed with all omitted variables restored');
    }
    expect(result.status, `${path.basename(command)} ${args.join(' ')}\n${result.error ?? ''}\n${result.stderr}\n${result.stdout}`).toBe(exit);
    return result.stdout.trimEnd();
  }
  const git = (cwd: string, ...args: string[]) => run(cwd, 'git', args);
  const cli = (name: string, args: string[], exit = 0, cwd = repo) => run(cwd, process.execPath, [script(name), ...args], exit);
  const lifeArgs = (action: string, ...args: string[]) => [builders, action, '--state', state, '--run', 'acceptance', ...args];
  const life = (action: string, ...args: string[]) => run(repo, process.execPath, lifeArgs(action, ...args));
  const json = (name: string, value: unknown, dir = root) => {
    const file = path.join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const replies = (...items: Reply[]) => {
    writeFileSync(callsFile, '');
    writeFileSync(repliesFile, JSON.stringify(items));
  };
  const calls = () => readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  git(root, 'init', '--bare', '--initial-branch=develop', origin);
  git(repo, 'init', '--initial-branch=develop');
  for (const [key, value] of Object.entries({ 'user.name': 'Acceptance Fixture', 'user.email': 'fixture@example.invalid',
    'core.hooksPath': path.join(root, 'no-hooks'), 'core.autocrlf': 'false', 'commit.gpgSign': 'false' })) git(repo, 'config', key, value);
  writeFileSync(path.join(repo, '.gitignore'), '.vocs-code/\n');
  writeFileSync(path.join(repo, 'feature.txt'), 'base\n');
  writeFileSync(path.join(repo, 'stable.txt'), 'stable\n');
  copyFileSync(script('check-plan'), path.join(repo, 'scripts/check-plan.mjs'));
  copyFileSync(path.join(fixtures, 'acceptance-check.mjs'), path.join(repo, 'scripts/acceptance-check.mjs'));
  writeFileSync(path.join(repo, 'scripts/check-policy.json'), JSON.stringify({ rules: [], fallback: {
    id: 'acceptance', paths: [], checks: ids.map((id) => ({ id, kind: 'command', required: true, command: checkCommand(id) })),
  } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Base with trusted check policy');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', 'origin', 'develop');
  const brief = path.join(root, 'brief.txt');
  writeFileSync(brief, 'Scripted offline change\n');

  function tree(name: string) {
    const dir = path.join(root, name);
    const branch = `builder/${name}`;
    git(repo, 'worktree', 'add', '-b', branch, dir, base);
    return { dir, branch };
  }
  function dispatch(worktree: ReturnType<typeof tree>, id: string, mode: string) {
    const proof = path.join(root, `${id}-proof.json`);
    const gate = path.join(root, `${id}-go`);
    const log = path.join(state, 'logs', `${id}.log`);
    const file = life('start', '--id', id, '--slice', 'S7', '--worktree', worktree.dir, '--branch', worktree.branch,
      '--base', 'origin/develop', '--brief', brief, '--log', log, '--harness', 'scripted', '--model', 'none',
      '--thinking', 'none', '--estimate', '1', '--', process.execPath, path.join(fixtures, 'builder.mjs'), mode, proof, gate);
    teardown.push(() => {
      if (['running', 'stalled'].includes(readJson(file).status)) {
        runTeardown([
          () => life('status'), // Capture the detached supervisor's child before stopping.
          () => life('stop', '--id', id),
        ]);
      }
    });
    return { file, proof, gate, log };
  }
  function watch(attempt: ReturnType<typeof dispatch>) {
    return new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, lifeArgs('watch', '--interval-min', '0.002'), options,
        (error, stdout, stderr) => error ? reject(new Error(`${error.message}\n${stdout}\n${stderr}`)) : resolve(stdout));
      let stdout = '';
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
        if (stdout.includes('Polling every') && !existsSync(attempt.gate)) writeFileSync(attempt.gate, 'go');
      });
    });
  }
  function handoff(dir: string, proof: Proof[]) {
    const head = git(dir, 'rev-parse', 'HEAD');
    const diff = git(dir, 'diff', '--no-ext-diff', base, head);
    const patchId = run(dir, 'git', ['patch-id', '--stable'], 0, `${diff}\n`).split(' ')[0];
    const plan = JSON.parse(cli('check-plan', ['--base', base, '--candidate', head], 0, dir)) as Plan;
    expect(plan).toMatchObject({ trusted: true, policySource: 'base', base, candidate: head });
    const required = plan.checks.filter((check) => check.required);
    expect(required.map(({ id }) => id)).toEqual(ids);
    const snapshot = (name: string, entries = required) => {
      // verify-evidence resolves input paths relative to the descriptor, not cwd.
      const descriptor = json(`${name}-inputs`, { version: 1, task, entries: entries.map(({ id, required, command }) => ({
        criterion: id, required, check: command, inputs: [{ path: inputFor(id) }],
      })) }, dir);
      try {
        return JSON.parse(cli('verify-evidence', ['snapshot', descriptor])) as { version: number; task: string; entries: Input[] };
      } finally {
        rmSync(descriptor, { force: true });
      }
    };
    const currentSnapshot = snapshot('current');
    const current = json('current', currentSnapshot);
    const record = (entries: Proof[]) => json('record', { version: 1, task, head, patchId, decisions: [], holds: [], next: [], entries });
    record(proof);
    const review = json('review', { head, patchId, reviewers: ['offline-reviewer'], blocking: [], ts });
    const metadata = { headRefOid: head, baseRefOid: git(origin, 'rev-parse', 'refs/heads/develop'), baseRefName: 'develop', state: 'OPEN', isDraft: false };
    const readiness = (mode: 'check' | 'merge', exit = 0) => JSON.parse(cli('pr-readiness', [mode, '--pr', '12',
      '--record', path.join(root, 'record.json'), '--current', current, '--review', review,
      ...(mode === 'check' ? ['--plan', json('plan', plan)] : ['--expect-head', head]),
    ], exit));
    return { head, metadata, readiness, record, snapshot, currentSnapshot, required };
  }
  return { root, origin, repo, base, git, life, tree, dispatch, watch, handoff, calls, replies, run };
}

it('wakes the Lead, verifies Builder proof, squash-merges into local origin, and cleans the Slice', async () => {
  const s = scenario();
  const worktree = s.tree('happy');
  const attempt = s.dispatch(worktree, 'happy-a1', 'happy');
  expect(readJson(attempt.file).status).toBe('running');
  expect(await s.watch(attempt)).toMatch(/Polling every[\s\S]*happy-a1\tdone\t/);
  expect(s.life('status')).toContain('happy-a1\tdone\t');
  expect(readJson(attempt.file)).toMatchObject({ status: 'done', endedAt: expect.any(String), summary: 'Scripted proof written' });

  const proof = readJson(attempt.proof) as { head: string; entries: Proof[] };
  const { head, metadata, readiness, currentSnapshot } = s.handoff(worktree.dir, proof.entries);
  expect(proof.head).toBe(head);
  const inputIds = (entries: Input[]) => entries.map(({ inputs }) => inputs.map(({ id }) => id));
  expect(inputIds(proof.entries)).toEqual(inputIds(currentSnapshot.entries));
  expect(inputIds(proof.entries)).toEqual([['file:feature.txt'], ['file:feature.txt'], ['file:stable.txt']]);
  const mergeCall = ['pr', 'merge', '12', '--squash', '--match-head-commit', head];
  s.replies([preflight, metadata], [preflight, metadata], [reread, { headRefOid: head }],
    [mergeCall, null], [readback, { state: 'MERGED', headRefOid: head, mergedAt: ts, mergeStateStatus: 'CLEAN', autoMergeRequest: null }]);
  expect(readiness('check')).toMatchObject({ status: 'READY', head, reasons: [], warnings: [],
    reuse: ids.map((id) => ({ id, action: 'carry-forward' })) });
  const report = readiness('merge');
  const landed = s.git(s.origin, 'rev-parse', 'refs/heads/develop');
  expect(report.merge).toMatchObject({ status: 'merged', state: 'MERGED', headRefOid: head, mergeCommit: { oid: landed } });
  expect(s.calls()).toEqual([preflight, preflight, reread, mergeCall, readback]);
  expect(landed).not.toBe(head);
  expect(s.git(s.origin, 'rev-list', '--parents', '-n', '1', landed)).toBe(`${landed} ${s.base}`);
  expect(s.git(s.origin, 'show', 'develop:feature.txt')).toBe('candidate');

  const merged = [{ headRefOid: head, mergedAt: ts, baseRefName: 'develop', headRepositoryOwner: { login: 'fixture' }, isCrossRepository: false }];
  s.replies([mergedList(worktree.branch), merged], [openList(worktree.branch), []]);
  const output = s.life('cleanup', '--slice', 'S7');
  expect(output).toContain(`Removed worktree ${worktree.dir}`);
  expect(output).toContain(`Removed branch ${worktree.branch}`);
  expect(s.calls()).toEqual([mergedList(worktree.branch), openList(worktree.branch)]);
  expect(existsSync(worktree.dir)).toBe(false);
  expect(s.git(s.repo, 'branch', '--list', worktree.branch)).toBe('');
}, 25_000);

async function rejectedProof(mode: 'missing' | 'fail', reason: { code: string; detail: string }) {
  const s = scenario();
  const unmerged = s.tree('unmerged');
  const attempt = s.dispatch(unmerged, 'negative-a1', mode);
  expect(await s.watch(attempt)).toContain('negative-a1\tdone\t');
  const { head, metadata, readiness } = s.handoff(unmerged.dir, readJson(attempt.proof).entries);
  s.replies([preflight, metadata], [preflight, metadata]);
  expect(readiness('check', 1)).toMatchObject({ status: 'NOT READY', reasons: [reason] });
  expect(readiness('merge', 1)).toMatchObject({ status: 'NOT READY', reasons: [reason],
    merge: { status: 'refused', reason: { code: 'not-ready' } } });
  expect(s.calls()).toEqual([preflight, preflight]);
  expect(s.git(s.origin, 'rev-parse', 'develop')).toBe(s.base);
  return { s, unmerged, attempt, head };
}

it('refuses a done Builder with FAIL proof', async () => {
  await rejectedProof('fail', { code: 'check-failed', detail: 'extra: FAIL' });
}, 25_000);

it('refuses a done Builder with missing proof and explains what cleanup kept', async () => {
  const { s, unmerged, attempt, head } = await rejectedProof('missing', {
    code: 'check-not-collected', detail: 'extra: MISSING from record',
  });
  const dirty = s.tree('dirty');
  writeFileSync(path.join(dirty.dir, 'keep.txt'), 'uncommitted work');
  const unrelated = path.join(s.root, 'unrelated');
  s.git(s.origin, 'worktree', 'add', '--detach', unrelated, s.base);
  // Seed terminal records to test the cleanup guards without launching more processes.
  // In particular, a stale/misdirected Builder record must not authorize deleting another repo's tree.
  const terminal = readJson(attempt.file);
  for (const [id, dir, branch] of [['dirty', dirty.dir, dirty.branch], ['unrelated', unrelated, 'unrelated']]) {
    writeFileSync(path.join(path.dirname(attempt.file), `${id}.json`), JSON.stringify({
      ...terminal, id, worktree: dir, branch, pid: 2_000_000_000, processStartTime: 'exited', children: [],
    }));
  }
  // Leave no checkout on this branch so that branch deletion reaches its own merge guard.
  s.git(s.repo, 'worktree', 'remove', unmerged.dir);
  s.replies([mergedList(unmerged.branch), []]);
  const output = s.life('cleanup', '--slice', 'S7');
  expect(output).toContain(`Kept worktree ${unrelated}: not a worktree of this repository`);
  expect(output).toContain(`Kept worktree ${dirty.dir}: dirty`);
  expect(output).toContain(`Kept branch ${unmerged.branch}: not merged`);
  expect(s.calls()).toEqual([mergedList(unmerged.branch)]);
  expect(readFileSync(path.join(unrelated, 'feature.txt'), 'utf8')).toBe('base\n');
  expect(readFileSync(path.join(dirty.dir, 'keep.txt'), 'utf8')).toBe('uncommitted work');
  expect(s.git(s.repo, 'rev-parse', unmerged.branch)).toBe(head);
}, 25_000);

it('stops a Builder with partial proof, then reruns only stale or missing checks on resume', async () => {
  const s = scenario();
  const worktree = s.tree('resume');
  const first = s.dispatch(worktree, 'resume-a1', 'interrupt');
  const deadline = Date.now() + 15_000; // Shorter than the scripted Builder's 20 s gate timeout.
  while (!existsSync(first.proof) && Date.now() < deadline) await sleep(30);
  expect(existsSync(first.proof), readFileSync(first.log, 'utf8')).toBe(true);
  const partial = readJson(first.proof) as { head: string; entries: Proof[] };
  expect(partial.entries.map(({ criterion, status }) => [criterion, status])).toEqual([['feature', 'PASS'], ['stable', 'PASS']]);
  // A status poll records the detached child identity, as the Lead's monitoring would.
  expect(s.life('status')).toContain('resume-a1\trunning\t');
  s.life('stop', '--id', 'resume-a1');
  expect(s.life('status')).toContain('resume-a1\tstopped\t');
  expect(readJson(first.file)).toMatchObject({ status: 'stopped', summary: 'Stopped by lead' });

  const next = s.dispatch(worktree, 'resume-a2', 'resume');
  expect(await s.watch(next)).toContain('resume-a2\tdone\t');
  expect(readJson(next.file)).toMatchObject({ id: 'resume-a2', branch: worktree.branch, status: 'done' });
  const { head, metadata, readiness, record, snapshot, required } = s.handoff(worktree.dir, partial.entries);
  expect(head).not.toBe(partial.head);
  expect(s.git(worktree.dir, 'rev-parse', 'HEAD^')).toBe(partial.head);
  expect(readJson(next.proof)).toEqual({ head, entries: [] });
  s.replies([preflight, metadata], [preflight, metadata]);
  const pending = readiness('check', 1);
  expect(pending).toMatchObject({ status: 'NOT READY', reasons: [
    { code: 'check-not-collected', detail: 'extra: MISSING from record' },
    { code: 'stale-inputs', detail: expect.stringMatching(/^feature: .*feature\.txt.*changed/) },
  ], reuse: [
    { id: 'extra', action: 'rerun', reason: 'MISSING from record' },
    { id: 'feature', action: 'rerun', reason: expect.stringContaining('feature.txt') },
    { id: 'stable', action: 'carry-forward' },
  ] });
  const reuse = pending.reuse as { id: string; action: string }[];
  const rerun = required.filter(({ id }) => reuse.some((item) => item.id === id && item.action === 'rerun'));
  const rebuilt = snapshot('rerun', rerun).entries.map((input): Proof => {
    const output = s.run(worktree.dir, process.execPath, ['scripts/acceptance-check.mjs', input.criterion]);
    expect(output).toBe(`${input.criterion}: PASS`);
    const log = path.join(s.root, `rerun-${input.criterion}.log`);
    writeFileSync(log, output);
    return { ...input, status: 'PASS', evidenceRefs: [log] };
  });
  record([...partial.entries.filter(({ criterion }) => reuse.some(({ id, action }) => id === criterion && action === 'carry-forward')), ...rebuilt]);
  expect(readiness('check')).toMatchObject({ status: 'READY', reasons: [], warnings: [],
    reuse: ids.map((id) => ({ id, action: 'carry-forward' })) });
  expect(s.calls()).toEqual([preflight, preflight]);
}, 28_000);
