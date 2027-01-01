/** Passive GitNexus indexing: lifecycle hooks stay non-blocking, duplicate work is coalesced, and
 * the analyzer can never rewrite project instruction files. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitnexusIndexer, type GitnexusIndexerOptions } from '../src/main/mcp/indexer';
import { runCapture, type CaptureResult } from '../src/main/runtime';

const ok = (stdout = 'indexed'): CaptureResult => ({ code: 0, stdout, stderr: '' });
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
const head = async () => 'c1';
type Run = NonNullable<GitnexusIndexerOptions['run']>;

describe('GitnexusIndexer', () => {
  it('coalesces passive hooks, runs them off the caller, and never edits instruction files', async () => {
    let finish: ((result: CaptureResult) => void) | undefined;
    const run = vi.fn((_command: string, _args: string[], _opts: { cwd: string; timeoutMs: number }) => new Promise<CaptureResult>((resolve) => { finish = resolve; }));
    const indexer = new GitnexusIndexer({ command: 'gitnexus', head, quietMs: 0, run });
    const cwd = path.resolve('repo');

    indexer.schedule({ cwd, projectRoot: cwd, reason: 'session-start' });
    indexer.schedule({ cwd, projectRoot: cwd, reason: 'pull-request' });

    // schedule() returned while the analyzer was still running, and both hooks share one run.
    await tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('gitnexus', ['analyze', '--skip-agents-md'], { cwd, timeoutMs: 600_000, lowPriority: true, signal: expect.any(AbortSignal) });
    finish?.(ok());
    await tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('serializes registry writers across repositories', async () => {
    const finishes: Array<(result: CaptureResult) => void> = [];
    const run = vi.fn((_command: string, _args: string[], _opts: { cwd: string; timeoutMs: number }) => new Promise<CaptureResult>((resolve) => finishes.push(resolve)));
    const indexer = new GitnexusIndexer({ command: 'npx', baseArgs: ['-y', 'gitnexus@latest'], head, run });
    const first = indexer.index({ cwd: path.resolve('one'), projectRoot: path.resolve('one'), reason: 'manual' });
    const second = indexer.index({ cwd: path.resolve('two'), projectRoot: path.resolve('two'), reason: 'manual' });

    await tick();
    expect(run).toHaveBeenCalledTimes(1);
    finishes.shift()?.(ok('one'));
    await expect(first).resolves.toMatchObject({ ok: true, output: 'one' });
    await tick();
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][1]).toEqual(['-y', 'gitnexus@latest', 'analyze', '--skip-agents-md']);
    finishes.shift()?.(ok('two'));
    await expect(second).resolves.toMatchObject({ ok: true, output: 'two' });
  });

  it('honors the built-in switches for passive work but keeps manual retries available', async () => {
    const run = vi.fn(async () => ok());
    const indexer = new GitnexusIndexer({ command: 'gitnexus', enabled: () => false, head, quietMs: 0, run });
    const root = path.resolve('off');

    indexer.schedule({ cwd: root, projectRoot: root, reason: 'session-start' });
    await tick();
    expect(run).not.toHaveBeenCalled();

    await expect(indexer.index({ cwd: root, projectRoot: root, reason: 'manual' })).resolves.toMatchObject({ ok: true });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not create a first index passively', async () => {
    const run = vi.fn(async () => ok());
    const indexer = new GitnexusIndexer({ command: 'gitnexus', indexed: async () => null, head, quietMs: 0, run });
    const root = path.resolve('new-repo');

    indexer.schedule({ cwd: root, projectRoot: root, reason: 'session-start' });
    await tick();
    expect(run).not.toHaveBeenCalled();

    // The MCP tab's explicit Index repo action is still allowed to create it.
    await expect(indexer.index({ cwd: root, projectRoot: root, reason: 'manual' })).resolves.toMatchObject({ ok: true });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('turns analyzer failures into results instead of rejecting a lifecycle hook', async () => {
    const logs: Array<[string, string]> = [];
    const indexer = new GitnexusIndexer({
      command: 'gitnexus',
      head,
      run: async () => ({ code: 1, stdout: '', stderr: 'graph write failed' }),
      log: (level, message) => logs.push([level, message])
    });
    const root = path.resolve('broken');

    await expect(indexer.index({ cwd: root, projectRoot: root, reason: 'manual' })).resolves.toEqual({ ok: false, error: 'graph write failed' });
    expect(logs.some(([level, message]) => level === 'warn' && message.includes('graph write failed'))).toBe(true);
  });
});

describe('passive indexing stays out of the way', () => {
  afterEach(() => vi.useRealTimers());
  const root = path.resolve('project');
  const setup = (opts: Partial<GitnexusIndexerOptions> = {}) => {
    vi.useFakeTimers();
    const state = { head: 'c1' as string | null };
    const run = vi.fn<Run>(async () => ok());
    const logs: string[] = [];
    const indexer = new GitnexusIndexer({ command: 'gitnexus', head: async () => state.head, run, log: (level, message) => logs.push(`${level} ${message}`), ...opts });
    const quiet = () => vi.advanceTimersByTimeAsync(60_000);
    const passive = (reason: 'session-start' | 'commit' | 'pull-request' | 'merge' = 'pull-request', cwd = root) => indexer.schedule({ cwd, projectRoot: root, reason });
    return { state, run, logs, indexer, quiet, passive };
  };

  it('analyzes a commit once, however often a session returns to its pull request', async () => {
    const { state, run, quiet, passive } = setup();
    for (let turn = 0; turn < 3; turn++) {
      passive();
      await quiet();
    }
    expect(run).toHaveBeenCalledTimes(1);
    state.head = 'c2';
    passive();
    await quiet();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not try a commit again after a run that failed or timed out', async () => {
    const run = vi.fn<Run>(async () => ({ code: null, stdout: '', stderr: 'timed out after 120000ms', timedOut: true }));
    const { indexer, quiet, passive } = setup({ run });
    passive();
    await quiet();
    passive('commit');
    await quiet();
    expect(run).toHaveBeenCalledTimes(1);
    // Somebody who asks for it gets it, at normal priority.
    await indexer.index({ cwd: root, projectRoot: root, reason: 'manual' });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls.map(([, , { lowPriority }]) => lowPriority)).toEqual([true, false]);
  });

  it('leaves an index alone that was made from the current commit, also after a restart', async () => {
    const { state, run, quiet, passive } = setup({ indexed: async () => ({ commit: 'c1' }) });
    passive('session-start');
    await quiet();
    expect(run).not.toHaveBeenCalled();
    state.head = 'c2';
    passive('session-start');
    await quiet();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('skips a checkout that is gone by the time it is its turn', async () => {
    const { state, run, quiet, passive, logs } = setup();
    passive('merge');
    state.head = null;
    await quiet();
    expect(run).not.toHaveBeenCalled();
    expect(logs.join()).toContain('the checkout is gone');
  });

  it('gives one run for triggers in a row, and does not wait forever for them to end', async () => {
    const { run, passive } = setup();
    for (let n = 0; n < 9; n++) {
      passive('commit');
      await vi.advanceTimersByTimeAsync(59_000);
    }
    expect(run).not.toHaveBeenCalled();
    passive('commit');
    await vi.advanceTimersByTimeAsync(59_000);
    passive('commit');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("refreshes the project's own checkout for work in a worktree, never the worktree", async () => {
    const indexed = vi.fn(async () => ({ commit: 'c0' }));
    const { run, quiet, passive } = setup({ indexed });
    passive('pull-request', path.join(root, '.vocs-code', 'worktrees', 'a'));
    passive('merge', path.join(root, '.vocs-code', 'worktrees', 'b'));
    await quiet();
    expect(indexed).toHaveBeenCalledWith(root);
    expect(run.mock.calls.map(([, , { cwd }]) => cwd)).toEqual([root]);
  });

  it('stops a passive run for a manual one, ahead of the passive ones that wait, and does it later', async () => {
    const run = vi.fn<Run>((_command, _args, { cwd, signal }) => new Promise((resolve) => {
      // `one` never ends by itself the first time.
      if (path.basename(cwd) !== 'one' || run.mock.calls.length > 1) resolve(ok());
      signal?.addEventListener('abort', () => resolve({ code: null, stdout: '', stderr: 'stopped' }));
    }));
    const { indexer, quiet } = setup({ run });
    const at = (name: string) => ({ cwd: path.resolve(name), projectRoot: path.resolve(name) });
    for (const name of ['one', 'two']) indexer.schedule({ ...at(name), reason: 'commit' });
    await quiet();
    await expect(indexer.index({ ...at('asked'), reason: 'manual' })).resolves.toMatchObject({ ok: true });
    await quiet();
    expect(run.mock.calls.map(([, , { cwd }]) => path.basename(cwd))).toEqual(['one', 'asked', 'two', 'one']);
  });

  it('logs how long a run took, whether it timed out, and the end of what it said', async () => {
    const results: CaptureResult[] = [
      ok(),
      { code: 1, stdout: 'progress '.repeat(200), stderr: 'the actual error' },
      { code: null, stdout: '', stderr: 'timed out after 120000ms', timedOut: true }
    ];
    const { indexer, logs } = setup({ run: async () => { await vi.advanceTimersByTimeAsync(1_500); return results.shift() ?? ok(); } });
    for (let n = 0; n < 3; n++) await indexer.index({ cwd: root, projectRoot: root, reason: 'manual' });
    const [updated, failed, late] = logs.filter((line) => !line.startsWith('debug'));
    expect(updated).toMatch(/^info gitnexus index updated \(manual\) after 1\.5s/);
    expect(failed).toMatch(/^warn gitnexus index failed \(manual\) after 1\.5s .*the actual error$/s);
    expect(late).toMatch(/^warn gitnexus index timed out \(manual\) after 1\.5s/);
  });
});

describe('low priority', () => {
  it('ends the whole command when it is stopped', async () => {
    const stop = new AbortController();
    const running = runCapture(process.execPath, ['-e', 'console.log(process.pid); setInterval(() => {}, 1000)'], { lowPriority: true, timeoutMs: 30_000, signal: stop.signal });
    setTimeout(() => stop.abort(), 1_500);
    const { code, stdout } = await running;
    expect(code).not.toBe(0);
    expect(() => process.kill(Number(stdout), 0)).toThrow();
  });

  // The index analyzer starts itself again with a bigger heap, so a child of the child is what counts.
  it('reaches the command and what it starts, and hands back output and exit code', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'low & priority '));
    try {
      const script = path.join(dir, 'tree.cjs');
      await fs.writeFile(script, `
        const own = require('node:os').getPriority();
        if (process.argv[2] === 'child') { console.log(own); process.exit(0); }
        const child = require('node:child_process').execFileSync(process.execPath, [__filename, 'child'], { encoding: 'utf8' });
        console.log(JSON.stringify({ own, child: Number(child), args: process.argv.slice(2) }));
        process.exit(3);`);
      let command = process.execPath;
      let args = [script];
      if (process.platform === 'win32') {
        // As npm installs a tool.
        command = path.join(dir, 'tool.cmd');
        args = [];
        await fs.writeFile(command, `@"${process.execPath}" "%~dp0tree.cjs" %*\r\n`);
      }
      const result = await runCapture(command, [...args, 'a b', 'c&d'], { cwd: dir, lowPriority: true });
      expect(result.code, result.stderr).toBe(3);
      const low = os.constants.priority.PRIORITY_LOW;
      expect(JSON.parse(result.stdout)).toEqual({ own: low, child: low, args: ['a b', 'c&d'] });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
