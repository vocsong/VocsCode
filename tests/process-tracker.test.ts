/**
 * The process tracker behind the Processes panel: which processes count as the app's, who each
 * works for, which ones were left behind (by a parent that died, or by an earlier run), and that
 * ending one ends its subtree and nothing else. A fake process table drives every case; the real
 * readers are covered in process-snapshot.test.ts.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ProcessTracker, type ProcessTrackerOptions } from '../src/main/process-tracker';
import { spawn } from 'node:child_process';
import { PosixProcessSource, WindowsProcessSource, type ProcessSource, type RawProcess, type WindowKind } from '../src/main/process-snapshot';
import * as registryFs from '../src/main/util/fs';
import type { ProcessSummary, TrackedProcess } from '../src/shared/processes';

const APP = 1000;
const T0 = 1_800_000_000_000;

class FakeSource implements ProcessSource {
  table: RawProcess[] = [];
  commands = new Map<number, string>();
  helperPid?: number;
  closed = false;
  async snapshot(): Promise<RawProcess[]> {
    return this.table.map((p) => ({ ...p }));
  }
  async commandLines(pids: number[]): Promise<Map<number, string>> {
    return new Map(pids.filter((pid) => this.commands.has(pid)).map((pid) => [pid, this.commands.get(pid)!]));
  }
  close(): void {
    this.closed = true;
  }
}

/** A Windows reader with session Jobs: members are set by the test, adoptions are recorded. */
class JobSource extends FakeSource {
  members = new Map<string, Set<number>>();
  calls: [string, { pid: number; startedAt: number }[]][] = [];
  refuse = new Set<number>();
  constructor(table: RawProcess[]) {
    super();
    this.table = table;
  }
  async adopt(owner: string, targets: { pid: number; startedAt: number }[]): Promise<Map<number, true | string>> {
    this.calls.push([owner, targets]);
    const out = new Map<number, true | string>();
    for (const t of targets) {
      if (this.refuse.has(t.pid)) {
        out.set(t.pid, 'assign 5');
        continue;
      }
      if (!this.members.has(owner)) this.members.set(owner, new Set());
      this.members.get(owner)!.add(t.pid);
      out.set(t.pid, true);
    }
    return out;
  }
  async jobs(): Promise<Map<string, number[]>> {
    const live = new Set(this.table.map((p) => p.pid));
    return new Map([...this.members].map(([owner, pids]) => [owner, [...pids].filter((pid) => live.has(pid))]));
  }
}

const proc = (pid: number, ppid: number, startedAt: number, name: string, over: Partial<RawProcess> = {}): RawProcess => ({ pid, ppid, startedAt, cpuMs: 0, memory: 1024 * 1024, name, ...over });

let dir: string;
let source: FakeSource;
let clock: number;
let signals: [number, NodeJS.Signals | 0][];
let summaries: ProcessSummary[];
let registryWrites: Promise<void>[];
let writeJsonSpy: MockInstance<typeof registryFs.writeJson>;

function tracker(over: Partial<ProcessTrackerOptions> = {}): ProcessTracker {
  return new ProcessTracker({
    source,
    rootPid: APP,
    internalPids: () => [APP, 1001],
    registryFile: path.join(dir, 'processes.json'),
    cpuCount: 4,
    now: () => clock,
    signal: (pid, sig) => {
      signals.push([pid, sig]);
    },
    platform: 'win32',
    observeSpawns: false,
    onSummary: (s) => summaries.push(s),
    ...over
  });
}

const byPid = (list: TrackedProcess[], pid: number) => list.find((p) => p.pid === pid);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-processes-'));
  registryWrites = [];
  const writeJson = registryFs.writeJson;
  writeJsonSpy = vi.spyOn(registryFs, 'writeJson').mockImplementation((...args) => {
    const write = writeJson(...args);
    registryWrites.push(write);
    return write;
  });
  source = new FakeSource();
  clock = T0;
  signals = [];
  summaries = [];
  source.table = [
    proc(4, 0, T0 - 900_000, 'System'),
    proc(APP, 900, T0 - 60_000, 'Vocs Code.exe'),
    // Chromium's renderer: part of the app, never listed.
    proc(1001, APP, T0 - 59_000, 'Vocs Code.exe')
  ];
});

afterEach(async () => {
  // Sampling starts atomic saves without awaiting them. Drain every real write (including queued
  // writes and failed-write cleanup) before rm: a late temp file can race directory removal.
  const results = await Promise.allSettled(registryWrites);
  writeJsonSpy.mockRestore();
  await fs.rm(dir, { recursive: true, force: true });
  for (const result of results) if (result.status === 'rejected') throw result.reason;
});

describe('process tracker', () => {
  it('lists what the app started and attributes it to the session that started it', async () => {
    source.table.push(
      proc(2000, APP, T0 - 30_000, 'claude.exe'),
      proc(2001, 2000, T0 - 29_000, 'conhost.exe'),
      proc(2002, 2000, T0 - 20_000, 'bash.exe'),
      proc(2003, 2002, T0 - 19_000, 'node.exe'),
      proc(3000, APP, T0 - 40_000, 'cmd.exe'),
      proc(3001, 3000, T0 - 39_000, 'node.exe'),
      // Not the app's: an unrelated process.
      proc(5000, 900, T0 - 10_000, 'chrome.exe')
    );
    source.commands.set(2003, 'node C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js run dev');
    const onSnapshot = vi.fn();
    const t = tracker({ onSnapshot });
    t.claim(2000, { sessionId: 's1' });
    t.claim(3000, { label: 'GitNexus server' });
    const list = await t.list();

    expect(onSnapshot).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([
      expect.objectContaining({ pid: 5000, startedAt: T0 - 10_000 })
    ]));
    expect(list.error).toBeUndefined();
    // The console host is tracked for ending but not listed; the app and its renderer never are.
    expect(list.processes.map((p) => p.pid).sort((a, b) => a - b)).toEqual([2000, 2002, 2003, 3000, 3001]);
    expect(byPid(list.processes, 2000)!.owner).toEqual({ sessionId: 's1' });
    expect(byPid(list.processes, 2003)!.owner).toEqual({ sessionId: 's1' });
    expect(byPid(list.processes, 2003)!.command).toContain('npm-cli.js run dev');
    // A label names the root that was started; its children only inherit who they work for.
    expect(byPid(list.processes, 3000)!.owner).toEqual({ label: 'GitNexus server' });
    expect(byPid(list.processes, 3001)!.owner).toEqual({});
    expect(list.processes.some((p) => p.orphaned)).toBe(false);
    expect(summaries.at(-1)).toMatchObject({
      count: 5,
      orphaned: 0,
      bySession: { s1: [expect.objectContaining({ pid: 2003, label: 'npm run dev' })] }
    });
  });

  it('never follows a reused PID: a process older than its recorded parent is not that parent\'s child', async () => {
    // 6000's parent PID is the app's, but it started before the app did: the PID was reused.
    source.table.push(proc(6000, APP, T0 - 120_000, 'stranger.exe'), proc(6001, 6000, T0 - 110_000, 'child.exe'));
    expect((await tracker().list()).processes).toEqual([]);
  });

  it('never lists, retains, adopts, or ends a process whose creation time could not be read', async () => {
    const jobs = new JobSource([
      ...source.table,
      proc(2000, APP, T0 - 30_000, 'claude.exe'),
      proc(2001, 2000, 0, 'unreadable.exe'),
      proc(2002, 2001, T0 - 120_000, 'unrelated.exe'),
      proc(2003, 2000, T0 - 20_000, 'node.exe'),
      proc(3000, 2500, 0, 'unreadable-job-member.exe')
    ]);
    jobs.members.set('s1', new Set([3000]));
    const t = tracker({ source: jobs });
    t.claim(2000, { sessionId: 's1' });
    expect((await t.list()).processes.map((p) => p.pid)).toEqual([2000, 2003]);
    expect(jobs.calls.flatMap(([, targets]) => targets.map((target) => target.pid))).toEqual([2000, 2003]);

    jobs.table = jobs.table.filter((p) => p.pid !== 2000);
    clock += 2_000;
    expect((await t.refresh()).processes.map((p) => p.pid)).toEqual([2003]);
    expect(summaries.at(-1)).toEqual({
      count: 1,
      orphaned: 1,
      bySession: { s1: [expect.objectContaining({ pid: 2003, detached: true })] }
    });
    expect(await t.end([{ pid: 2001, startedAt: 0 }, { pid: 3000, startedAt: 0 }])).toMatchObject({
      ended: 0,
      failed: [{ pid: 2001 }, { pid: 3000 }]
    });
    expect(signals).toEqual([]);
  });

  it('does not infer orphan ownership when a sampled parent loses its creation time', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'));
    const t = tracker();
    t.claim(2000, { sessionId: 's1' });
    expect((await t.list()).processes.map((p) => p.pid)).toEqual([2000]);

    source.table.find((p) => p.pid === 2000)!.startedAt = 0;
    source.table.push(proc(2001, 2000, T0 + 1_000, 'other.exe'));
    clock += 2_000;
    expect((await t.refresh()).processes).toEqual([]);
    expect(summaries.at(-1)).toEqual({ count: 0, orphaned: 0 });
  });

  it.each(['missing', 'unreadable'])('does not infer children when the app identity is %s', async (root) => {
    source.table = source.table.filter((p) => p.pid !== APP);
    if (root === 'unreadable') source.table.push(proc(APP, 900, 0, 'Vocs Code.exe'));
    source.table.push(proc(2000, APP, T0 - 120_000, 'other.exe'));
    expect((await tracker().list()).processes).toEqual([]);
  });

  it('excludes Windows system processes even when creation times are visible or recorded', async () => {
    const osLogon = proc(5000, 4000, T0 - 120_000, 'WINLOGON.EXE');
    await fs.writeFile(path.join(dir, 'processes.json'), JSON.stringify({
      version: 1, savedAt: T0, processes: [{ ...osLogon, owner: { sessionId: 's1' } }]
    }));
    const jobs = new JobSource([...source.table, osLogon, proc(5001, APP, T0 - 30_000, 'Csrss.exe')]);
    const t = tracker({ source: jobs });
    expect((await t.list()).processes).toEqual([]);
    expect(summaries.at(-1)).toEqual({ count: 0, orphaned: 0 });
    expect(jobs.calls).toEqual([]);
    expect(await t.end([{ pid: 5000, startedAt: osLogon.startedAt }, { pid: 5001, startedAt: T0 - 30_000 }])).toMatchObject({
      ended: 0,
      failed: [{ pid: 5000 }, { pid: 5001 }]
    });
    expect(signals).toEqual([]);
    await Promise.all(registryWrites);
    expect(JSON.parse(await fs.readFile(path.join(dir, 'processes.json'), 'utf8')).processes).toEqual([]);
  });

  it('attributes a terminal tab\'s shell and what runs in it to that tab\'s session', async () => {
    source.table.push(proc(7000, APP, T0 - 10_000, 'powershell.exe'), proc(7001, 7000, T0 - 5_000, 'node.exe'));
    const t = tracker({ terminalRoots: () => [{ pid: 7000, sessionId: 's2', terminalId: 't1', title: 'PowerShell' }] });
    const list = await t.list();
    expect(byPid(list.processes, 7000)!.owner).toEqual({ sessionId: 's2', terminalId: 't1', label: 'PowerShell' });
    expect(byPid(list.processes, 7001)!.owner).toEqual({ sessionId: 's2', terminalId: 't1' });
  });

  it('tracks a terminal shell even when the pseudo-console, not the app, is its recorded parent', async () => {
    source.table.push(proc(7100, 4, T0 - 10_000, 'pwsh.exe'), proc(7101, 7100, T0 - 5_000, 'node.exe'));
    const t = tracker({ terminalRoots: () => [{ pid: 7100, sessionId: 's2', terminalId: 't2', title: 'pwsh' }] });
    const list = await t.list();
    expect(list.processes.map((p) => p.pid)).toEqual([7100, 7101]);
    expect(list.processes.every((p) => !p.orphaned && p.owner.sessionId === 's2')).toBe(true);
  });

  it('keeps a process whose Vocs Code parent exited, flagged as left behind with its subtree', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe'), proc(2003, 2002, T0 - 19_000, 'esbuild.exe'));
    const t = tracker();
    t.claim(2000, { sessionId: 's1' });
    await t.list();

    // The harness exits; Windows does not re-parent, so the dev server still points at the dead PID.
    source.table = source.table.filter((p) => p.pid !== 2000);
    clock += 10_000;
    const list = await t.list();
    expect(list.processes.map((p) => p.pid).sort((a, b) => a - b)).toEqual([2002, 2003]);
    for (const p of list.processes) {
      expect(p.orphaned).toBe(true);
      expect(p.owner.sessionId).toBe('s1');
      expect(p.previousRun).toBeUndefined();
    }
    expect(summaries.at(-1)).toMatchObject({
      count: 2,
      orphaned: 2,
      bySession: { s1: [expect.objectContaining({ pid: 2002, detached: true })] }
    });
  });

  it('claims a child a tracked process started just before it died, but not an older stranger with that parent PID', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'));
    const t = tracker();
    t.claim(2000, { sessionId: 's1' });
    await t.list();

    clock += 10_000;
    source.table = source.table.filter((p) => p.pid !== 2000);
    // Started after the last sample by the now-dead harness: still the app's.
    source.table.push(proc(2005, 2000, T0 + 4_000, 'node.exe'));
    // Already running at the last sample without being under the harness: not the app's.
    source.table.push(proc(2006, 2000, T0 - 5_000, 'other.exe'));
    const list = await t.list();
    expect(list.processes.map((p) => p.pid)).toEqual([2005]);
    expect(list.processes[0]).toMatchObject({ orphaned: true, owner: { sessionId: 's1' } });
  });

  it('finds what an earlier run left behind, by PID and creation time, from the saved list', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe'));
    source.commands.set(2002, 'node server.js');
    const first = tracker();
    first.claim(2000, { sessionId: 's1' });
    await first.list();
    await Promise.all(registryWrites);
    expect(await fs.readFile(path.join(dir, 'processes.json'), 'utf8')).toContain('"pid": 2002');

    // The app quits: its direct children die with it, the grandchild survives. A new run starts.
    source.table = [
      proc(4, 0, T0 - 900_000, 'System'),
      proc(8000, 900, T0 + 60_000, 'Vocs Code.exe'),
      proc(2002, 2000, T0 - 20_000, 'node.exe'),
      proc(2010, 2002, T0 + 61_000, 'node.exe'),
      // The harness's PID was reused by an unrelated process; it must not be adopted.
      proc(2000, 900, T0 + 50_000, 'notepad.exe')
    ];
    clock = T0 + 120_000;
    const second = tracker({ rootPid: 8000, internalPids: () => [8000] });
    const list = await second.list();
    expect(list.processes.map((p) => p.pid).sort((a, b) => a - b)).toEqual([2002, 2010]);
    expect(byPid(list.processes, 2002)).toMatchObject({ orphaned: true, previousRun: true, owner: { sessionId: 's1' }, command: 'node server.js' });
    expect(byPid(list.processes, 2010)).toMatchObject({ orphaned: true, previousRun: true });
    expect(summaries.at(-1)).toEqual({ count: 2, orphaned: 2 });
  });

  it('starts from the live tree when the saved list is corrupt, keeping a copy and saying so', async () => {
    await fs.writeFile(path.join(dir, 'processes.json'), '{"version":1,"processes":[{"pid":');
    source.table.push(proc(2000, APP, T0 - 30_000, 'node.exe'));
    const logs: [string, string][] = [];
    const list = await tracker({ log: (level, message) => logs.push([level, message]) }).list();
    expect(list.processes.map((p) => p.pid)).toEqual([2000]);
    expect(logs.some(([level, message]) => level === 'warn' && message.includes('is not valid JSON'))).toBe(true);
    expect((await fs.readdir(dir)).some((name) => name.startsWith('processes.json.corrupt-'))).toBe(true);
  });

  it('retries a save that failed on the next sample, even when nothing changed', async () => {
    const file = path.join(dir, 'processes.json');
    // A directory where the file belongs makes the atomic rename fail.
    await fs.mkdir(file);
    source.table.push(proc(2000, APP, T0 - 30_000, 'node.exe'));
    const logs: [string, string][] = [];
    const t = tracker({ log: (level, message) => logs.push([level, message]) });
    await t.list();
    await expect(registryWrites[0]).rejects.toThrow();
    void registryWrites.shift(); // This rejection is expected and has already been checked.
    expect(logs.some(([level, message]) => level === 'warn' && message.includes('could not save the process list'))).toBe(true);

    await fs.rm(file, { recursive: true });
    clock += 10_000;
    await t.refresh();
    await Promise.all(registryWrites);
    expect(await fs.readFile(file, 'utf8')).toContain('"pid": 2000');
  });

  it('ends a target and its whole subtree, parents first, and refuses anything it does not track', async () => {
    source.table.push(
      proc(2000, APP, T0 - 30_000, 'claude.exe'),
      proc(2001, 2000, T0 - 29_000, 'conhost.exe'),
      proc(2002, 2000, T0 - 20_000, 'bash.exe'),
      proc(2003, 2002, T0 - 19_000, 'node.exe'),
      proc(3000, APP, T0 - 40_000, 'gitnexus.exe'),
      proc(5000, 900, T0 - 10_000, 'chrome.exe')
    );
    const t = tracker();
    const result = await t.end([
      { pid: 2000, startedAt: T0 - 30_000 },
      // Same PID, different creation time: a stale row naming a reused PID.
      { pid: 3000, startedAt: T0 - 1 },
      { pid: 5000, startedAt: T0 - 10_000 },
      { pid: APP, startedAt: T0 - 60_000 },
      { pid: 1001, startedAt: T0 - 59_000 }
    ]);
    expect(signals.map(([pid]) => pid)).toEqual([2000, 2001, 2002, 2003]);
    expect(signals.every(([, sig]) => sig === 'SIGKILL')).toBe(true);
    expect(result.ended).toBe(4);
    expect(result.failed.map((f) => f.pid).sort((a, b) => a - b)).toEqual([1001, 3000, 5000, APP].sort((a, b) => a - b));
  });

  it('ends nothing when the fresh sample fails, rather than trusting an older one', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'node.exe'));
    const t = tracker();
    await t.list();
    source.snapshot = async () => {
      throw new Error('The Windows process reader stopped answering.');
    };
    const result = await t.end([{ pid: 2000, startedAt: T0 - 30_000 }]);
    expect(signals).toEqual([]);
    expect(result).toEqual({ ended: 0, failed: [{ pid: 2000, error: 'The Windows process reader stopped answering.' }] });
  });

  it('gives POSIX processes a chance to exit before a SIGKILL', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'node'), proc(2001, 2000, T0 - 20_000, 'node'));
    const alive = new Set([2001]);
    const t = tracker({
      platform: 'linux',
      signal: (pid, sig) => {
        signals.push([pid, sig]);
        if (sig === 0 && !alive.has(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }
    });
    const result = await t.end([{ pid: 2000, startedAt: T0 - 30_000 }]);
    expect(result).toEqual({ ended: 2, failed: [] });
    expect(signals).toEqual([[2000, 'SIGTERM'], [2001, 'SIGTERM'], [2000, 0], [2001, 0], [2001, 'SIGKILL']]);
  });

  describe('stopping a session', () => {
    /** Ends for real in the made-up table, unless it refuses. */
    const deadly = (refuses: number[] = []) => (pid: number, sig: NodeJS.Signals | 0) => {
      if (!source.table.some((p) => p.pid === pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      if (sig === 0) return;
      signals.push([pid, sig]);
      if (refuses.includes(pid)) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      source.table = source.table.filter((p) => p.pid !== pid);
    };
    /** Its harness goes, and what that had started stays. `parent`: what the system then calls their parent. */
    const gone = (pid: number, parent = pid) => async () => {
      source.table = source.table.filter((p) => p.pid !== pid).map((p) => p.ppid === pid ? { ...p, ppid: parent } : p);
    };
    const ended = () => [...new Set(signals.map(([pid]) => pid))].sort((a, b) => a - b);

    it('ends what the session started, with its children, and nothing of anybody else', async () => {
      const jobs = new JobSource([
        ...source.table,
        proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'bash.exe'), proc(2003, 2002, T0 - 19_000, 'node.exe'),
        // Detached: its launcher had exited before anybody looked.
        proc(3000, 2500, T0 - 5_000, 'node.exe'), proc(3001, 3000, T0 - 4_000, 'esbuild.exe'),
        // Another session, the user's own terminal tab, an app service, and the same program started by the user.
        proc(4000, APP, T0 - 30_000, 'claude.exe'), proc(4001, 4000, T0 - 20_000, 'node.exe'),
        proc(7100, APP, T0 - 8_000, 'pwsh.exe'), proc(7101, 7100, T0 - 7_000, 'node.exe'),
        proc(8000, APP, T0 - 8_000, 'node.exe'), proc(5000, 900, T0 - 10_000, 'node.exe')
      ]);
      jobs.members.set('s1', new Set([2000, 3000, 3001]));
      source = jobs;
      const t = tracker({ signal: deadly(), terminalRoots: () => [{ pid: 7100, sessionId: 's2', terminalId: 't1' }] });
      t.claim(2000, { sessionId: 's1' });
      t.claim(4000, { sessionId: 's2' });
      expect(await t.endStarted(['s1'], gone(2000))).toBe(true);
      expect(ended()).toEqual([2002, 2003, 3000, 3001]);
      expect(t.leftRunning('s1', 0)).toEqual([]);
      signals = [];
      expect(await t.endStarted(['s2'], gone(4000))).toBe(true);
      expect(ended(), 'the tab is the user’s, though it is in the same session').toEqual([4001]);
    });

    it('ends nothing if whoever stopped it says no once it is stopped, and names the tabs in which something runs', async () => {
      source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe'), proc(7100, APP, T0 - 8_000, 'pwsh.exe'), proc(7101, 7100, T0 - 7_000, 'vim.exe'));
      const t = tracker({ signal: deadly(), terminalRoots: () => [{ pid: 7100, sessionId: 's1', terminalId: 't1', title: 'My tab' }] });
      t.claim(2000, { sessionId: 's1' });
      const order: string[] = [];
      await t.endStarted(['s1'], async () => { order.push('stopped'); await gone(2000)(); }, async () => { order.push('asked'); return false; });
      expect(order).toEqual(['stopped', 'asked']);
      await expect(t.endStarted(['s1'], async () => undefined, async () => { throw new Error('In use'); })).rejects.toThrow('In use');
      expect(signals).toEqual([]);
      await t.endStarted(['s1'], async () => undefined, async () => true);
      expect(ended()).toEqual([2002]);
      expect([t.openTabs('s1'), t.openTabs('s2')]).toEqual([['My tab'], []]);
    });

    it('still names what outlived a stop after a clean-up that was not to go on', async () => {
      source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe'));
      source.commands.set(2002, 'node stubborn.js');
      const t = tracker({ signal: deadly([2002]) });
      t.claim(2000, { sessionId: 's1' });
      await t.endStarted(['s1'], gone(2000));
      await t.endStarted(['s1'], async () => undefined, async () => false);
      expect(t.leftRunning('s1', Infinity)).toEqual(['stubborn.js']);
    });

    it('names what would not end, once with what is under it', async () => {
      source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe'), proc(2003, 2002, T0 - 19_000, 'node.exe'), proc(2004, 2000, T0 - 18_000, 'node.exe'));
      source.commands.set(2002, 'node stubborn.js').set(2003, 'node worker.js').set(2004, 'node vite.js');
      const t = tracker({ signal: deadly([2002, 2003]) });
      t.claim(2000, { sessionId: 's1' });
      expect(await t.endStarted(['s1'], gone(2000))).toBe(true);
      expect(source.table.map((p) => p.pid)).not.toContain(2004);
      expect(t.leftRunning('s1', 0)).toEqual(['stubborn.js']);
      source.table = source.table.filter((p) => p.pid !== 2002 && p.pid !== 2003);
      await t.refresh();
      expect(t.leftRunning('s1', 0), 'until it is over').toEqual([]);
    });

    it('ends what was seen under the harness on POSIX, where it gets another parent, and forces only what ignores the first signal', async () => {
      source.table.push(proc(2000, APP, T0 - 30_000, 'claude'), proc(2002, 2000, T0 - 20_000, 'node'), proc(2003, 2002, T0 - 19_000, 'node'), proc(5000, 1, T0 - 10_000, 'node'));
      const end = deadly();
      const t = tracker({ platform: 'linux', signal: (pid, sig) => pid === 2003 && sig === 'SIGTERM' ? void signals.push([pid, sig]) : end(pid, sig) });
      t.claim(2000, { sessionId: 's1' });
      expect(await t.endStarted(['s1'], gone(2000, 1))).toBe(true);
      expect(signals).toEqual([[2002, 'SIGTERM'], [2003, 'SIGTERM'], [2003, 'SIGKILL']]);
    });

    it('leaves and names what may come from the user’s terminal tab, or from a stranger with a reused PID', async () => {
      const jobs = new JobSource([
        ...source.table, proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'bash.exe'),
        proc(7100, APP, T0 - 8_000, 'pwsh.exe'), proc(3000, 2500, T0 - 5_000, 'node.exe')
      ]);
      // The tab is in the session's Job too, so that Job can't tell which of the two started 3000.
      jobs.members.set('s1', new Set([2000, 7100, 3000]));
      jobs.commands.set(3000, 'node server.js').set(3100, 'node late.js');
      source = jobs;
      const t = tracker({ signal: deadly(), terminalRoots: () => [{ pid: 7100, sessionId: 's1', terminalId: 't1' }] });
      t.claim(2000, { sessionId: 's1' });
      await t.refresh();
      expect(await t.endStarted(['s1'], async () => {
        await gone(2000)();
        // All that speaks for it is the number of a parent that is gone.
        source.table = [...source.table.filter((p) => p.pid !== 2002), proc(3100, 2002, T0, 'node.exe')];
      })).toBe(true);
      expect(signals).toEqual([]);
      expect(t.leftRunning('s1', 0).sort()).toEqual(['late.js', 'server.js']);
      expect((await t.list()).processes.map((p) => p.pid)).toEqual(expect.arrayContaining([3000, 3100, 7100]));
    });

    describe('programs with a window', () => {
      const kinds = new Map<number, WindowKind>();
      const withWindows = (over: Partial<Record<'fails', boolean>> = {}) => {
        kinds.clear();
        const jobs = new JobSource([...source.table, proc(2000, APP, T0 - 30_000, 'claude.exe')]);
        source = Object.assign(jobs, { windowPrograms: async (ps: readonly { pid: number }[]) => {
          if (over.fails) throw new Error('no answer');
          return new Map(ps.flatMap(({ pid }) => kinds.has(pid) ? [[pid, kinds.get(pid)!] as const] : []));
        } });
        const t = tracker({ signal: deadly() });
        t.claim(2000, { sessionId: 's1' });
        kinds.set(2000, 'gui');
        return { t, jobs };
      };

      it('leaves one with what was started from it, also when it closed since, and ends the rest', async () => {
        const { t, jobs } = withWindows();
        source.table.push(proc(2002, 2000, T0 - 20_000, 'node.exe'), proc(2010, 2000, T0 - 20_000, 'code.exe'), proc(2011, 2010, T0 - 19_000, 'node.exe'), proc(2012, 2011, T0 - 18_000, 'bash.exe'));
        for (const pid of [2002, 2011, 2012]) kinds.set(pid, 'none');
        kinds.set(2010, 'window');
        await t.refresh();
        clock += 10_000;
        // The editor is gone, and something of it nobody had seen shows up in the session's Job.
        source.table = source.table.filter((p) => p.pid !== 2010).concat(proc(2013, 2010, T0 - 1_000, 'node.exe'), proc(3000, 2500, T0 - 1_000, 'node.exe'));
        jobs.members.get('s1')!.add(2013).add(3000);
        kinds.set(2013, 'none').set(3000, 'none');
        await t.endStarted(['s1'], gone(2000));
        expect(ended()).toEqual([2002]);
        expect(t.leftRunning('s1', 0)).toHaveLength(3);
      });

      it('counts one made for the desktop without a window, unless it was told to run without any', async () => {
        const { t } = withWindows();
        source.table.push(proc(2010, 2000, T0 - 20_000, 'tray.exe'), proc(2020, 2000, T0 - 20_000, 'chrome.exe'), proc(2021, 2020, T0 - 19_000, 'chrome.exe'), proc(2030, 2000, T0 - 20_000, 'chrome.exe'));
        source.commands.set(2020, 'chrome.exe --headless=new --remote-debugging-port=0').set(2021, 'chrome.exe --type=gpu-process').set(2030, 'chrome.exe --headless');
        for (const pid of [2010, 2020, 2021]) kinds.set(pid, 'gui');
        kinds.set(2030, 'window');
        await t.endStarted(['s1'], gone(2000));
        expect(ended()).toEqual([2020, 2021]);
      });

      it('leaves what it can’t look at', async () => {
        const one = withWindows();
        source.table.push(proc(2002, 2000, T0 - 20_000, 'node.exe'), proc(2003, 2000, T0 - 19_000, 'secret.exe'));
        kinds.set(2002, 'none');
        await one.t.endStarted(['s1'], gone(2000));
        expect(ended()).toEqual([2002]);
        signals = [];
        source.table = source.table.filter((p) => p.pid !== 2003);
        const all = withWindows({ fails: true });
        source.table.push(proc(2002, 2000, T0 - 20_000, 'node.exe'));
        await all.t.endStarted(['s1'], gone(2000));
        expect(signals).toEqual([]);
        expect(all.t.leftRunning('s1', 0)).toHaveLength(1);
      });
    });

    describe('what an independent check found', () => {
      type Row = [pid: number, ppid: number, at: number, name?: string, command?: string];
      const world = (rows: Row[], over: Partial<ProcessTrackerOptions> = {}) => {
        const kinds = new Map<number, WindowKind | undefined>();
        const s = { kinds, looks: 0, onLook: (_n: number): void => undefined, members: new Map<string, number[]>(), add: (...[pid, ppid, at, name = 'node.exe', command = `${name} ${pid}.js`]: Row) => {
          source.table.push(proc(pid, ppid, T0 + at, name));
          source.commands.set(pid, command);
        } };
        source = Object.assign(new FakeSource(), {
          table: source.table,
          snapshot: async () => { s.onLook(++s.looks); return source.table.map((p) => ({ ...p })); },
          jobs: async () => s.members,
          windowPrograms: async (ps: readonly { pid: number }[]) => new Map(ps.flatMap(({ pid }) => { const kind = kinds.has(pid) ? kinds.get(pid) : 'none'; return kind ? [[pid, kind] as const] : []; }))
        });
        s.add(2000, APP, -30_000, 'claude.exe');
        for (const row of rows) s.add(...row);
        const t = tracker({ signal: deadly(), ...over });
        t.claim(2000, { sessionId: 's1', harness: true });
        return { s, t };
      };

      it('looks again for a window and a terminal tab right before it ends anything', async () => {
        let tabs: { pid: number; terminalId: string; sessionId: string }[] = [];
        const { s, t } = world([[2002, 2000, -20_000], [2003, 2000, -20_000], [2004, 2000, -20_000]], { terminalRoots: () => tabs });
        // The third look is the one it ends things on.
        s.onLook = (n) => { if (n === 3) { s.kinds.set(2002, 'window'); tabs = [{ pid: 2003, terminalId: 'mine', sessionId: 's1' }]; } };
        await t.endStarted(['s1'], gone(2000));
        expect(ended()).toEqual([2004]);
      });

      it.each([['notepad.exe', 'notepad.exe C:\\docs\\mcp.txt'], ['editor.exe', 'editor.exe --headless-profile']])('is not fooled by what %s was told to open', async (name, command) => {
        const { s, t } = world([[2002, 2000, -20_000, name, command]]);
        s.kinds.set(2002, 'gui');
        await t.endStarted(['s1'], gone(2000));
        expect(signals).toEqual([]);
      });

      it('leaves what was started by something it can’t look at', async () => {
        const { s, t } = world([[2002, 2000, -20_000, 'locked.exe'], [2003, 2002, -19_000]]);
        s.kinds.set(2002, undefined);
        await t.endStarted(['s1'], gone(2000));
        expect(signals).toEqual([]);
      });

      it('leaves a harness that someone started again before the old one was gone', async () => {
        const { s, t } = world([[2002, 2000, -20_000]]);
        await t.endStarted(['s1'], async () => {
          await gone(2000)();
          clock += 10;
          s.add(2100, APP, 10, 'claude.exe');
          s.add(2101, 2100, 10);
          t.claim(2100, { sessionId: 's1', harness: true });
          clock += 20;
        });
        expect(ended()).toEqual([2002]);
      });

      it.each(['the Jobs', 'one of its processes'])('says that it can’t be sure when it could not read %s', async (what) => {
        const { s, t } = world([]);
        expect(await t.endStarted(['s1'], async () => {
          await gone(2000)();
          source.table.push(proc(3000, 999, what === 'the Jobs' ? T0 : 0, 'node.exe'));
          s.members.set('s1', [3000]);
          if (what === 'the Jobs') Object.assign(source, { jobs: async () => { throw new Error('no answer'); } });
        })).toBe(false);
        expect(signals).toEqual([]);
      });

      it('saves that something has got a window since', async () => {
        const { s, t } = world([[2002, 2000, -20_000]]);
        const saved = async () => { await Promise.allSettled(registryWrites); return (JSON.parse(await fs.readFile(path.join(dir, 'processes.json'), 'utf8')) as { processes: { pid: number; unproven?: boolean }[] }).processes.find((p) => p.pid === 2002)?.unproven; };
        await t.refresh();
        expect(await saved()).toBeUndefined();
        s.kinds.set(2002, 'window');
        await t.refresh();
        expect(await saved()).toBe(true);
      });

      it('leaves a process that has the PID of the harness by the time anybody looks', async () => {
        const { s, t } = world([]);
        source.table = source.table.filter((p) => p.pid !== 2000);
        // At once, and it got into the Job by that number.
        s.add(2000, 888, 5, 'user-shell.exe');
        s.add(2001, 2000, 10);
        s.members.set('s1', [2000, 2001]);
        clock += 1_000;
        await t.endStarted(['s1'], async () => undefined);
        expect(signals).toEqual([]);
      });

      it.each(['by the last look', 'before Stop looks at all'])('leaves what a new turn started, also when its harness is gone %s', async (when) => {
        const { s, t } = world([[2002, 2000, -20_000]]);
        const over = () => { source.table = source.table.filter((p) => p.pid !== 2100); };
        if (when === 'by the last look') s.onLook = (n) => { if (n === 3) over(); };
        await t.endStarted(['s1'], async () => {
          await gone(2000)();
          clock += 10;
          t.claim(2100, { sessionId: 's1', harness: true });
          s.add(2100, APP, 10, 'claude.exe');
          s.add(2101, 2100, 15);
          if (when === 'by the last look') return;
          // The app looks by itself every few seconds, too.
          await t.refresh();
          over();
        });
        expect(ended()).toEqual([2002]);
      });

      it.each([
        ['a program for the desktop right under the launcher of a harness', 'gui', 'editor.exe'],
        ['an editor with a file that is called --headless', 'gui', 'editor.exe -- "--headless"'],
        ['an editor with --headless in the name of its file', 'gui', 'editor.exe "C:\\notes\\draft --headless meeting.txt"']
      ] as const)('leaves %s', async (what, kind, command) => {
        const { s, t } = world([[2002, 2000, -20_000, 'editor.exe', command]]);
        if (what.includes('launcher')) source.table = source.table.map((p) => p.pid === 2000 ? { ...p, name: 'cmd.exe' } : p);
        s.kinds.set(2002, kind);
        await t.endStarted(['s1'], gone(2000));
        expect(signals).toEqual([]);
        expect(t.leftRunning('s1', 0).join()).toContain('editor');
      });

      it('knows whose child it is when both started in the same millisecond', async () => {
        const { s, t } = world([[2003, 2002, -20_000], [2002, 2000, -20_000, 'editor.exe']]);
        await t.endStarted(['s1'], async () => {
          await gone(2000)();
          s.members.set('s1', [2003, 2002]);
          s.kinds.set(2002, 'window');
        });
        expect(signals).toEqual([]);
      });

      it('forces nothing on POSIX that opened a window while it had time to end', async () => {
        const { s, t } = world([[2002, 2000, -20_000]], { platform: 'linux', signal: (pid, sig) => { signals.push([pid, sig]); s.kinds.set(pid, 'gui'); } });
        await t.endStarted(['s1'], gone(2000, 1));
        expect(signals).toEqual([[2002, 'SIGTERM']]);
        expect(t.leftRunning('s1', 0)).toHaveLength(1);
      });

      it.each(['a member of its Job that the table lacks', 'one it knew whose age it can’t read any more', 'nothing before it stopped the harness'])('says that it can’t be sure after it read %s', async (what) => {
        const { s, t } = world([[2002, 2000, -20_000]]);
        await t.refresh();
        const read = source.snapshot.bind(source);
        if (what.startsWith('nothing')) source.snapshot = async () => { throw new Error('busy'); };
        const sure = await t.endStarted(['s1'], async () => {
          source.snapshot = read;
          await gone(2000)();
          if (what.startsWith('a member')) s.members.set('s1', [3999]);
          if (what.startsWith('one it knew')) source.table = source.table.map((p) => p.pid === 2002 ? { ...p, startedAt: 0 } : p);
        });
        expect(sure).toBe(false);
      });

      it('leaves what a new turn started on POSIX, where a start is only known to the second', async () => {
        const { s, t } = world([[2002, 2000, -20_000]], { platform: 'linux' });
        clock = T0 + 700;
        await t.endStarted(['s1'], async () => {
          await gone(2000, 1)();
          t.claim(2100, { sessionId: 's1', harness: true });
          s.add(2100, APP, 0, 'claude');
          s.add(2101, 2100, 0);
          await t.refresh();
          // Its harness is gone, and it has another parent.
          source.table = source.table.filter((p) => p.pid !== 2100).map((p) => p.pid === 2101 ? { ...p, ppid: 1 } : p);
        });
        expect(ended()).toEqual([2002]);
      });

      it('still knows whose a process is when its age and the Jobs could not be read at once', async () => {
        const { s, t } = world([[2002, 2000, -20_000]]);
        const age = (startedAt: number) => { source.table = source.table.map((p) => p.pid === 2002 ? { ...p, startedAt } : p); };
        const read = (source as ProcessSource).jobs?.bind(source);
        s.onLook = (n) => { if (n === 3) { age(T0 - 20_000); Object.assign(source, { jobs: read }); } };
        expect(await t.endStarted(['s1'], async () => { await gone(2000)(); age(0); Object.assign(source, { jobs: async () => { throw new Error('busy'); } }); })).toBe(true);
        expect(ended()).toEqual([2002]);
      });

      it('still knows whose a process is after its age could not be read for a moment', async () => {
        const { s, t } = world([[2002, 2000, -20_000]]);
        const age = (startedAt: number) => { source.table = source.table.map((p) => p.pid === 2002 ? { ...p, startedAt } : p); };
        s.onLook = (n) => { if (n === 3) age(T0 - 20_000); };
        expect(await t.endStarted(['s1'], async () => { await gone(2000)(); age(0); })).toBe(true);
        expect(ended()).toEqual([2002]);
      });

      it('saves whose a process is once that is known better, and is done with that when it closes', async () => {
        let tabs: { pid: number; terminalId: string; sessionId: string }[] = [];
        const { t } = world([[2002, 2000, -20_000]], { terminalRoots: () => tabs });
        await t.refresh();
        await Promise.allSettled(registryWrites);
        tabs = [{ pid: 2002, terminalId: 'mine', sessionId: 's1' }];
        await t.close();
        const saved = JSON.parse(await fs.readFile(path.join(dir, 'processes.json'), 'utf8')) as { processes: { pid: number; owner: object }[] };
        expect(saved.processes.find((p) => p.pid === 2002)?.owner).toEqual({ sessionId: 's1', terminalId: 'mine' });
      });

      it('forces nothing on POSIX whose PID went to another process while it had time to end', async () => {
        const { t } = world([[2002, 2000, -20_000]], { platform: 'linux', signal: (pid, sig) => {
          signals.push([pid, sig]);
          if (sig === 'SIGTERM') source.table = [...source.table.filter((p) => p.pid !== pid), proc(pid, 1, T0 + 5, 'editor')];
        } });
        await t.endStarted(['s1'], gone(2000, 1));
        expect(signals).toEqual([[2002, 'SIGTERM']]);
      });
    });

    it('trusts what the last run saved only if that run knew what it had inferred', async () => {
      const saved = (marks: object, more: object = {}) => fs.writeFile(path.join(dir, 'processes.json'), JSON.stringify({ version: 1, savedAt: T0, ...marks, processes: [{ pid: 5000, ppid: 4000, startedAt: T0 - 90_000, name: 'node.exe', owner: { sessionId: 's1' }, ...more }] }));
      const stop = async () => {
        signals = [];
        source.table = [...source.table.filter((p) => p.pid !== 5000), proc(5000, 4000, T0 - 90_000, 'node.exe')];
        const t = tracker({ signal: deadly() });
        await t.endStarted(['s1'], async () => undefined);
        await Promise.allSettled(registryWrites);
        return { ended: ended(), left: t.leftRunning('s1', 0) };
      };
      await saved({});
      expect(await stop(), 'an older version').toEqual({ ended: [], left: ['node'] });
      const file = JSON.parse(await fs.readFile(path.join(dir, 'processes.json'), 'utf8')) as object;
      expect(file, 'the older version still reads it').toMatchObject({ version: 1, marks: 1, processes: [{ pid: 5000, startedAt: T0 - 90_000, owner: { sessionId: 's1' }, unproven: true }] });
      expect(await stop(), 'and it stays that way').toEqual({ ended: [], left: ['node'] });
      await saved({ marks: 1 });
      expect(await stop(), 'this version').toEqual({ ended: [5000], left: [] });
    });

    it('leaves the session alone if it goes on meanwhile', async () => {
      source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe'));
      const t = tracker({ signal: deadly() });
      t.claim(2000, { sessionId: 's1' });
      t.claim(4000, { sessionId: 's2' });
      await t.endStarted(['s1', 's2'], async (id) => {
        if (id === 's1') return gone(2000)();
        // Someone wrote to the first while the second was being stopped.
        clock += 1_000;
        t.claim(2100, { sessionId: 's1' });
        source.table.push(proc(2100, APP, clock, 'claude.exe'), proc(2101, 2100, clock + 10, 'node.exe'));
      });
      expect(ended()).toEqual([2002]);
    });

    it('ends nothing and says so when what runs can’t be read', async () => {
      source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe'));
      const t = tracker({ signal: deadly() });
      t.claim(2000, { sessionId: 's1' });
      const stop = vi.fn(async () => { source.snapshot = async () => { throw new Error('no answer'); }; });
      expect(await t.endStarted(['s1'], stop)).toBe(false);
      expect(stop).toHaveBeenCalledExactlyOnceWith('s1');
      expect(signals).toEqual([]);
    });

    it('says so when it could look only once the harness was gone', async () => {
      source.table.push(proc(2000, APP, T0 - 30_000, 'claude'), proc(2002, 2000, T0 - 20_000, 'node'));
      const read = source.snapshot.bind(source);
      source.snapshot = async () => { throw new Error('not yet'); };
      const t = tracker({ signal: deadly(), platform: 'linux' });
      t.claim(2000, { sessionId: 's1' });
      expect(await t.endStarted(['s1'], async () => { await gone(2000, 1)(); source.snapshot = read; })).toBe(false);
      expect(signals).toEqual([]);
    });

    it('does it to real processes, and leaves an identical one of the user alone', async () => {
      const real = process.platform === 'win32' ? new WindowsProcessSource(path.resolve(__dirname, '..', 'resources', 'processes', 'windows-process-snapshot.ps1')) : new PosixProcessSource();
      const code = 'setInterval(() => {}, 1000)';
      const start = (script: string) => spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
      const user = start(code);
      const grandchild = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(code)}], { stdio: 'ignore' }); console.log(process.pid + ' ' + c.pid); ${code}`;
      const harness = start(`require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'ignore'], detached: true }); ${code}`);
      const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      let started: number[] = [];
      const t = tracker({ source: real, rootPid: process.pid, internalPids: () => [process.pid], platform: process.platform, signal: undefined, now: undefined, registryFile: undefined });
      try {
        t.claim(harness.pid!, { sessionId: 's1' });
        started = await new Promise<number[]>((resolve) => harness.stdout!.once('data', (d: Buffer) => resolve(String(d).trim().split(' ').map(Number))));
        expect(started.map(alive)).toEqual([true, true]);
        await t.refresh();
        expect(await t.endStarted(['s1'], async () => {
          const over = new Promise((resolve) => harness.once('exit', resolve));
          harness.kill('SIGKILL');
          await over;
        })).toBe(true);
        expect(started.map(alive)).toEqual([false, false]);
        expect(alive(user.pid!)).toBe(true);
        expect(t.leftRunning('s1', 0)).toEqual([]);
      } finally {
        for (const pid of [user.pid!, harness.pid!, ...started]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
        await t.close();
      }
    }, 150_000);
  });

  it('knows a harness by who started it, through its launcher, but not what it starts', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'cmd.exe'), proc(2001, 2000, T0 - 29_000, 'node.exe'), proc(2002, 2001, T0 - 20_000, 'node.exe'));
    source.commands.set(2000, 'cmd.exe /d /s /c ""C:\\npm\\pi.cmd" --mode rpc --session x"').set(2001, 'node C:\\some\\cli.js --mode rpc').set(2002, 'node server.js');
    const t = tracker();
    t.claim(2000, { sessionId: 's1', harness: true });
    await t.refresh();
    expect(t.leftRunning('s1', 0)).toEqual(['server.js']);
    source.table = source.table.filter((p) => p.pid !== 2002);
    clock += 10_000;
    await t.refresh();
    expect(t.leftRunning('s1', 0)).toEqual([]);
    expect(t.lastSign('s1')?.at, 'only the end of the server was one').toBe(clock);
    source.table = source.table.map((p) => p.pid === 2001 ? { ...p, cpuMs: 60_000 } : p);
    clock += 10_000;
    await t.refresh();
    expect(t.lastSign('s1')?.at, 'a busy harness is no work').toBe(clock - 10_000);
  });

  it('attributes a process started through a launcher that has exited to its session, through the session Job', async () => {
    // claude.exe ran a PowerShell tool that Start-Processed a server window and exited: the window's
    // recorded parent (2500) was never sampled, so no parent chain leads back to the app.
    source.table.push(proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(3000, 2500, T0 - 5_000, 'powershell.exe'), proc(3001, 3000, T0 - 4_000, 'node.exe'));
    const without = tracker();
    without.claim(2000, { sessionId: 's1' });
    expect((await without.list()).processes.map((p) => p.pid)).toEqual([2000]);

    const jobs = new JobSource(source.table);
    jobs.members.set('s1', new Set([2000, 3000, 3001]));
    const t = tracker({ source: jobs });
    t.claim(2000, { sessionId: 's1' });
    const list = await t.list();
    expect(list.processes.map((p) => p.pid)).toEqual([2000, 3000, 3001]);
    expect(byPid(list.processes, 3000)).toMatchObject({ owner: { sessionId: 's1' }, orphaned: true });
    expect(byPid(list.processes, 3001)).toMatchObject({ owner: { sessionId: 's1' }, orphaned: true });
    expect(byPid(list.processes, 3000)!.previousRun).toBeUndefined();
  });

  it('puts a session\'s processes and terminal shells into its Job at spawn and when found, never app services', async () => {
    const jobs = new JobSource([
      ...source.table,
      proc(2000, APP, T0 - 30_000, 'claude.exe'),
      proc(2001, 2000, T0 - 29_000, 'node.exe'),
      proc(2002, 2000, T0 - 29_000, 'conhost.exe'),
      proc(3000, APP, T0 - 40_000, 'cmd.exe'),
      proc(3001, 3000, T0 - 39_000, 'node.exe'),
      proc(7100, APP, T0 - 8_000, 'powershell.exe'),
      proc(7101, 7100, T0 - 7_000, 'node.exe')
    ]);
    const t = tracker({
      source: jobs,
      terminalRoots: () => [{ pid: 7100, sessionId: 's2', terminalId: 't2' }]
    });
    // At spawn, before the harness can start anything: no creation time is known yet.
    t.claim(2000, { sessionId: 's1' });
    await expect.poll(() => jobs.calls.length).toBe(1);
    // Only one that was there by then: later that PID may be anybody's.
    expect(jobs.calls[0]).toEqual(['s1', [{ pid: 2000, startedAt: 0, latest: T0 + 50, parent: APP }]]);
    t.claim(3000, { label: 'GitNexus server' });
    expect(jobs.calls).toHaveLength(1);

    await t.list();
    expect(jobs.calls.slice(1).sort(([a], [b]) => a.localeCompare(b))).toEqual([
      ['s1', [{ pid: 2001, startedAt: T0 - 29_000 }]],
      ['s2', [{ pid: 7100, startedAt: T0 - 8_000 }, { pid: 7101, startedAt: T0 - 7_000 }]]
    ]);
    // Members are not adopted again.
    clock += 2_000;
    await t.list();
    expect(jobs.calls).toHaveLength(3);
  });

  it('leaves an earlier run\'s leftover out of the session Job, and left behind across samples', async () => {
    await fs.writeFile(path.join(dir, 'processes.json'), JSON.stringify({ version: 1, savedAt: T0, processes: [{ pid: 5000, ppid: 4000, startedAt: T0 - 90_000, name: 'node.exe', owner: { sessionId: 's1' } }] }));
    const jobs = new JobSource([...source.table, proc(5000, 4000, T0 - 90_000, 'node.exe'), proc(2000, APP, T0 - 30_000, 'claude.exe')]);
    const t = tracker({ source: jobs });
    t.claim(2000, { sessionId: 's1' });
    for (let i = 0; i < 2; i++) {
      clock += 2_000;
      const list = await t.list();
      expect(byPid(list.processes, 5000)).toMatchObject({ orphaned: true, previousRun: true, owner: { sessionId: 's1' } });
    }
    expect(jobs.calls.flatMap(([, targets]) => targets.map((target) => target.pid))).not.toContain(5000);
    // Even listed by a Job (another path put it there), it keeps what is known about it.
    jobs.members.get('s1')!.add(5000);
    clock += 2_000;
    expect(byPid((await t.list()).processes, 5000)).toMatchObject({ previousRun: true });
  });

  it('does not retry a process the reader refused to put into a Job', async () => {
    const jobs = new JobSource([...source.table, proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2001, 2000, T0 - 29_000, 'elevated.exe')]);
    jobs.refuse.add(2001);
    const logs: string[] = [];
    const t = tracker({ source: jobs, log: (_level, message) => logs.push(message) });
    t.claim(2000, { sessionId: 's1' });
    await t.list();
    expect(jobs.calls.flatMap(([, targets]) => targets.map((target) => target.pid))).toEqual([2000, 2001]);
    expect(logs.some((m) => m.includes('2001 stays out of s1') && m.includes('assign 5'))).toBe(true);
    clock += 2_000;
    await t.list();
    expect(jobs.calls).toHaveLength(2);
  });

  it('reports CPU as a share of the whole machine between two samples', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'node.exe', { cpuMs: 1_000 }));
    const t = tracker();
    expect(byPid((await t.list()).processes, 2000)!.cpu).toBeUndefined();
    source.table = source.table.map((p) => (p.pid === 2000 ? { ...p, cpuMs: 3_000 } : p));
    clock += 2_000;
    // 2 s of CPU over 2 s of wall time on 4 cores is a quarter of the machine.
    expect(byPid((await t.list()).processes, 2000)!.cpu).toBeCloseTo(25);
  });

  it('answers a polling panel from the last sample while it is fresh', async () => {
    source.table.push(proc(2000, APP, T0 - 30_000, 'node.exe'));
    const t = tracker();
    const first = await t.list();
    source.table.push(proc(2001, APP, T0 - 1_000, 'node.exe'));
    clock += 500;
    expect(await t.list()).toBe(first);
    clock += 1_500;
    expect((await t.list()).processes).toHaveLength(2);
  });

  it('reports an unreadable process table instead of an empty one', async () => {
    source.snapshot = async () => {
      throw new Error('The Windows process reader did not start.');
    };
    const list = await tracker().list();
    expect(list).toMatchObject({ processes: [], error: 'The Windows process reader did not start.' });
  });

  it('does not take a startup snapshot after closing the reader', async () => {
    vi.useFakeTimers();
    const snapshot = vi.spyOn(source, 'snapshot');
    try {
      const t = tracker({ registryFile: undefined });
      t.start();
      await t.close();
      expect(source.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      snapshot.mockRestore();
      vi.useRealTimers();
    }
  });

  it('tells when a session’s own commands last did something, and when it can’t tell', async () => {
    const t = tracker({ registryFile: undefined });
    t.claim(2000, { sessionId: 's_a' });
    expect(t.lastSign('s_a'), 'not looked yet').toBeUndefined();
    const claude = proc(2000, APP, T0 - 30_000, 'claude.exe', { cpuMs: 9_000 });
    const [shell, build] = [proc(2002, 2000, T0 - 20_000, 'cmd.exe'), proc(2003, 2002, T0 - 19_000, 'node.exe')];
    source.commands.set(2000, 'claude.exe --print').set(2002, 'cmd.exe /c npm run build').set(2003, 'node build.js');
    const sample = async (at: number, ...rows: RawProcess[]) => { source.table = [proc(APP, 900, T0 - 60_000, 'Vocs Code.exe'), ...rows]; clock = at; await t.refresh(); return t.lastSign('s_a')?.at; };
    expect(await sample(T0, claude), 'an agent alone is no command').toBe(0);
    expect(await sample(T0 + 10_000, claude, shell, build)).toBe(T0 + 10_000);
    expect(await sample(T0 + 20_000, { ...claude, cpuMs: 60_000 }, shell, { ...build, cpuMs: 40 }), 'neither the agent nor a few milliseconds count').toBe(T0 + 10_000);
    expect(await sample(T0 + 30_000, claude, shell, { ...build, cpuMs: 120 }), 'but they add up').toBe(T0 + 30_000);
    expect(await sample(T0 + 40_000, claude, shell, { ...build, cpuMs: 130 }, proc(2004, 2003, T0 + 35_000, 'esbuild.exe')), 'a new process, however deep').toBe(T0 + 40_000);
    expect(await sample(T0 + 50_000, claude), 'and that they ended').toBe(T0 + 50_000);
    expect(t.lastSign('s_other')).toEqual({ at: 0, clear: true });
    clock += 61_000;
    expect(t.lastSign('s_a')?.at, 'nothing is looked at while nothing is left to look at').toBe(T0 + 50_000);
    await t.close();
  });

  it('counts a command as Claude Code really starts it, and no MCP server', async () => {
    const t = tracker({ registryFile: undefined });
    t.claim(2000, { sessionId: 's_a' });
    const script = 'bash.exe -c "source /c/Users/me/.claude/shell-snapshots/snapshot-bash-1.sh && eval \'cd /g/mcp-hub && for n in 1 2 3; do sleep 5; done\'"';
    source.commands.set(2000, 'claude.exe --print').set(2002, script).set(2003, script).set(2004, 'cmd.exe /c npx some-mcp-server').set(2005, 'node some-mcp-server.js');
    const at = (cpu: number, mcp: number) => [
      proc(APP, 900, T0 - 60_000, 'Vocs Code.exe'), proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'bash.exe'), proc(2003, 2002, T0 - 19_000, 'bash.exe', { cpuMs: cpu }),
      proc(2010, 2000, T0 - 20_000, 'conhost.exe', { cpuMs: mcp }), proc(2011, 2003, T0 - 19_000, 'conhost.exe'),
      proc(2004, 2000, T0 - 20_000, 'cmd.exe'), proc(2005, 2004, T0 - 19_000, 'node.exe', { cpuMs: mcp })];
    const sample = async (now: number, rows: RawProcess[]) => { source.table = rows; clock = now; await t.refresh(); return t.lastSign('s_a')?.at; };
    t.start();
    expect(await sample(T0, at(0, 0))).toBe(T0);
    expect(await sample(T0 + 10_000, at(150, 0)), 'the loop itself works').toBe(T0 + 10_000);
    expect(await sample(T0 + 20_000, at(150, 9_000)), 'a busy MCP server is no work').toBe(T0 + 10_000);
    source.commands.set(2020, 'bash -lc "npm --workspace packages/mcp-server run build"').set(2021, 'node build.js');
    const build = [proc(2020, 2000, T0 - 20_000, 'bash.exe'), proc(2021, 2020, T0 - 19_000, 'node.exe', { cpuMs: 9_000 })];
    expect(await sample(T0 + 21_000, [...at(150, 9_000), ...build]), 'building one is').toBe(T0 + 21_000);
    await sample(T0 + 22_000, at(150, 9_000));
    expect(t.lastSign('s_a')?.clear, 'its sleep has left the tree').toBe(false);
    source.commands.set(2006, 'node build.js');
    await sample(T0 + 30_000, [...at(150, 9_000), proc(2006, 2003, T0 + 25_000, 'node.exe')]);
    expect(t.lastSign('s_a')).toEqual({ at: T0 + 30_000, clear: true });
    clock += 61_000;
    expect(t.lastSign('s_a'), 'too long ago to say').toBeUndefined();
    await t.close();
  });

  it('names what a session left running, once it has looked after the turn', async () => {
    const t = tracker({ registryFile: undefined });
    t.claim(2000, { sessionId: 's_a' });
    source.commands.set(2000, 'claude.exe --print').set(2002, 'node server.js');
    source.table = [proc(APP, 900, T0 - 60_000, 'Vocs Code.exe'), proc(2000, APP, T0 - 30_000, 'claude.exe'), proc(2002, 2000, T0 - 20_000, 'node.exe')];
    clock = T0;
    await t.refresh();
    expect(t.leftRunning('s_a', T0 - 1)).toHaveLength(1);
    expect(t.leftRunning('s_a', T0), 'that may have been part of the turn').toEqual([]);
    expect(t.leftRunning('s_other', 0)).toEqual([]);
    await t.close();
  });

  it('still samples once at startup and once more before closing an active reader', async () => {
    vi.useFakeTimers();
    const snapshot = vi.spyOn(source, 'snapshot');
    try {
      const t = tracker({ registryFile: undefined });
      t.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(snapshot).toHaveBeenCalledTimes(1);
      await t.close();
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(source.closed).toBe(true);
    } finally {
      snapshot.mockRestore();
      vi.useRealTimers();
    }
  });

  it('saves on close only after it has sampled, and closes its reader', async () => {
    const t = tracker();
    await t.close();
    expect(source.closed).toBe(true);
    await expect(fs.stat(path.join(dir, 'processes.json'))).rejects.toThrow();
  });
});
