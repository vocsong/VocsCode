/**
 * What cleaning up after a job does to programs that can hold something of the user, with real processes, a real
 * terminal tab, real Git worktrees and the real process tracker (spec 2026-12-26, B-53). Only the agent is scripted. The
 * test starts every program itself, off the screen, and ends only those.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WindowsProcessSource } from '../src/main/process-snapshot';
import { ProcessTracker } from '../src/main/process-tracker';
import { TerminalManager } from '../src/main/terminal';
import { defaultSettings } from '../src/main/settings';
import { jobDetail, jobStatus } from '../src/shared/bots';
import { closeWorlds, git, makeWorld, there, withJob, type World } from './support/bots';
import { alive, compilePrograms } from './support/windows-programs';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const TITLE = 'Build the page';
const soon = { timeout: 60_000, interval: 100 };
let tools = '';
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); await closeWorlds(); }, 60_000);

const card = (world: World) => { const job = world.jobOf(TITLE); return jobDetail(job, jobStatus(job, [])); };

/** A job whose agent runs in its folder and starts these programs, each in the folder given for it. */
async function working(programs: Record<string, { exe: 'gui' | 'node'; cwd?: 'elsewhere' }>, waits: Parameters<typeof makeWorld>[0] = {}) {
  const world = await makeWorld(waits);
  const { job } = await withJob(world, TITLE);
  await vi.waitFor(() => expect(Object.keys(world.jobOf(TITLE).seenTurns)).toHaveLength(1), soon);
  const [sessionId] = job.sessionIds;
  const folder = job.worktree!.path;
  const terminals = new TerminalManager({ dir: path.join(world.dir, 'terminals'), settings: () => defaultSettings().terminal, version: '0', cwdOf: () => folder, push: () => undefined, log: () => undefined });
  const tracker = new ProcessTracker({
    source: new WindowsProcessSource(path.resolve(import.meta.dirname, '..', 'resources', 'processes', 'windows-process-snapshot.ps1')), rootPid: process.pid, internalPids: () => [process.pid], observeSpawns: false,
    terminalRoots: () => terminals.activity().map(({ pid, sessionId: id, terminalId }) => ({ pid, sessionId: id, terminalId, title: terminals.list().find((tab) => tab.id === terminalId)?.title }))
  });
  const pidFile = (name: string) => path.join(world.dir, `${name}.pid`);
  const server = path.join(tools, 'server.js');
  const start = Object.entries(programs).map(([name, { exe, cwd }]) =>
    `spawn(${JSON.stringify(exe === 'gui' ? path.join(tools, 'gui.exe') : process.execPath)}, ${JSON.stringify(exe === 'gui' ? [pidFile(name), 'window'] : [server, pidFile(name)])}, { stdio: 'ignore', detached: true, windowsHide: true, cwd: ${JSON.stringify(cwd ? tools : folder)} });`);
  const agent: ChildProcess = spawn(process.execPath, ['-e', `const { spawn } = require('child_process'); process.stdin.once('data', () => { ${start.join(' ')} }); setTimeout(() => {}, 120000);`], { stdio: ['pipe', 'ignore', 'ignore'], cwd: folder });
  const pids: Record<string, number> = {};
  cleanup.push(() => tracker.close(), () => terminals.closeAll(), () => { for (const pid of [agent.pid!, ...Object.values(pids)]) if (alive(pid)) process.kill(pid, 'SIGKILL'); });
  await tracker.refresh();
  tracker.claim(agent.pid!, { sessionId: sessionId!, harness: true });
  await tracker.refresh();
  agent.stdin!.write('go\n');
  await expect.poll(async () => {
    for (const name of Object.keys(programs)) pids[name] = Number(await fs.readFile(pidFile(name), 'utf8').catch(() => '0'));
    return Object.keys(programs).filter((name) => !alive(pids[name]!));
  }, soon).toEqual([]);
  const stopAgent = async () => { if (!alive(agent.pid!)) return; const over = new Promise((resolve) => agent.once('exit', resolve)); agent.kill(); await over; };
  /** Joins the tracker to the bots, as the app does. */
  const join = (to: World) => {
    to.endStarted.mockImplementation(async (ids, stop, mayEnd) => {
      const sure = await tracker.endStarted(ids, async (id) => { await stop(id); await stopAgent(); }, mayEnd);
      to.outlived.set(sessionId!, tracker.leftRunning(sessionId!, Infinity));
      to.openTabs.set(sessionId!, tracker.openTabs(sessionId!));
      return sure;
    });
  };
  join(world);
  return { world, job, folder, tracker, terminals, pids, join, sessionId: sessionId! };
}
const state = (pids: Record<string, number>) => Object.fromEntries(Object.entries(pids).map(([name, pid]) => [name, alive(pid)]));

describe.runIf(process.platform === 'win32')('cleaning up beside programs of the user, on Windows', () => {
  beforeAll(async () => {
    tools = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-programs-')));
    await compilePrograms(tools);
    await fs.writeFile(path.join(tools, 'server.js'), "require('fs').writeFileSync(process.argv[2], String(process.pid)); setTimeout(() => {}, 120000);");
  }, 120_000);
  afterAll(() => fs.rm(tools, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  it('ends the job’s server, leaves its browser open, and removes the folder that nothing holds', async () => {
    const { world, job, folder, pids } = await working({ browser: { exe: 'gui', cwd: 'elsewhere' }, server: { exe: 'node' } });
    await world.service.jobAction(job.id, 'drop');
    expect(state(pids)).toEqual({ browser: true, server: false });
    await vi.waitFor(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'), soon);
    expect(await there(folder)).toBe(false);
  }, 120_000);

  it('ends the server of a job that finished, which nobody stopped before, and leaves its browser open', async () => {
    const { world, job, folder, pids } = await working({ browser: { exe: 'gui', cwd: 'elsewhere' }, server: { exe: 'node' } });
    world.chat = async ({ text, call }) => { if (text.endsWith('End it')) await call('finish_job', { job: job.id, outcome: 'done', summary: 'It runs.' }); };
    const { chatSessionId } = world.service.snapshot().bots[0]!;
    await vi.waitFor(() => expect(world.manager.get(chatSessionId!)?.status).toBe('idle'), soon);
    expect(world.endStarted).not.toHaveBeenCalled();
    expect(state(pids)).toEqual({ browser: true, server: true });
    await world.manager.send(chatSessionId!, { text: 'End it' });
    await vi.waitFor(() => expect(world.jobOf(TITLE)).toMatchObject({ ended: { outcome: 'finished' }, cleanup: { state: 'done' } }), soon);
    // Only the clean-up asked for it: Stop hands over one function, not two. While Windows still holds the folder it
    // tries again, up to three times (`tidyMs` in support/bots.ts), and asks again each time.
    const { calls } = world.endStarted.mock;
    const failed = `Tries that failed: ${world.log.mock.calls.map(([, text]) => text).filter((text) => text.includes(`${job.id} was not cleaned up`)).join(' | ') || 'none'}`;
    expect(calls.length, failed).toBeGreaterThanOrEqual(1);
    expect(calls.length, failed).toBeLessThanOrEqual(4);
    expect(calls, failed).toEqual(calls.map(() => [job.sessionIds, expect.any(Function), expect.any(Function)]));
    expect(state(pids)).toEqual({ browser: true, server: false });
    expect(await there(folder)).toBe(false);
  }, 120_000);

  it('leaves an editor and a terminal tab in the folder open, keeps the folder whole and names both', async () => {
    const { world, job, folder, pids, terminals, tracker, sessionId } = await working({ editor: { exe: 'gui' } });
    const tab = terminals.create(sessionId, { shell: 'cmd' });
    await vi.waitFor(() => expect(terminals.activity()[0]?.pid).toBeGreaterThan(0), soon);
    pids.tab = terminals.activity()[0]!.pid!;
    await tracker.refresh();
    await fs.writeFile(path.join(folder, 'idea.md'), 'an idea\n');
    await world.service.jobAction(job.id, 'drop');
    expect(state(pids)).toEqual({ editor: true, tab: true });
    await vi.waitFor(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('blocked'), soon);
    expect(state(pids)).toEqual({ editor: true, tab: true });
    expect(await fs.readFile(path.join(folder, 'idea.md'), 'utf8')).toBe('an idea\n');
    expect(git(folder, 'status', '--porcelain')).toBe('?? idea.md');
    expect(card(world)).toMatch(/^A program still has its folder open\. Still running: .*gui.*, the terminal tab “.+” in its session\. Close what uses it, then choose “Clean up again”\.$/);

    // The user closes both, and it goes, with a way back to what was not committed.
    process.kill(pids.editor!, 'SIGKILL');
    await terminals.close(tab.id);
    await vi.waitFor(() => expect(alive(pids.tab!)).toBe(false), soon);
    await world.service.jobAction(job.id, 'clean');
    await vi.waitFor(() => expect(world.jobOf(TITLE).cleanup?.state).toBe('done'), soon);
    expect(await there(folder)).toBe(false);
    const [point] = world.service.snapshot().restore;
    expect(git(world.repo, 'show', `${await world.service.restore(point!.id)}:idea.md`)).toBe('an idea');
  }, 120_000);
});
