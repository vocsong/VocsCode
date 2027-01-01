/** What was using the PC when the window lagged (src/main/lag-record.ts): the numbers, how often, and what never counts as a delay. */
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessList, TrackedProcess } from '../src/shared/processes';
import { watchEventLoop } from '../src/main/diag';
import type { DiagnosticEventInput } from '../src/main/diagnostics';
import { LagRecorder, type AppProcess } from '../src/main/lag-record';

const CORES = 4;
const MB = 2 ** 20;
let idle = 0;
let busy = 0;
let app: AppProcess[] = [];
let events: DiagnosticEventInput[] = [];
const log = vi.fn();

const appProcess = (pid: number, type: string, cpuSeconds: number, memoryMb: number): AppProcess =>
  ({ pid, type, creationTime: 1, cpu: { cumulativeCPUUsage: cpuSeconds }, memory: { workingSetSize: memoryMb * 1024 } });
const started = (pid: number, name: string, cpu: number, memoryMb: number, command?: string): TrackedProcess =>
  ({ pid, ppid: 1, startedAt: 1, name, cpu, memory: memoryMb * MB, command, owner: {} });
const create = () => new LagRecorder({ emit: (event) => { events.push(event); } }, log, () => app);

beforeEach(() => {
  vi.useFakeTimers();
  idle = busy = 0;
  events = [];
  log.mockReset();
  app = [appProcess(1, 'Browser', 10, 200), appProcess(2, 'Tab', 20, 300), appProcess(3, 'GPU', 5, 100), appProcess(4, 'Utility', 1, 40), appProcess(5, 'Utility', 1, 20)];
  vi.spyOn(os, 'cpus').mockImplementation(() => [{ model: '', speed: 0, times: { idle, user: busy, nice: 0, sys: 0, irq: 0 } }]);
  vi.spyOn(os, 'availableParallelism').mockReturnValue(CORES);
  vi.spyOn(os, 'freemem').mockReturnValue(1_000 * MB);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a snapshot', () => {
  it('says what used the CPU and memory, and holds no command line or path', () => {
    const recorder = create();
    const { stop } = recorder.start();
    const processes: ProcessList = { sampledAt: Date.now(), processes: [
      started(10, 'node.exe', 30, 500, 'node C:\\private-canary\\gitnexus\\cli.js analyze --skip-agents-md'),
      started(11, 'node.exe', 5, 100), started(12, 'C:\\private-canary\\claude.exe', 1, 900), started(13, 'git.exe', 0, 1), started(14, 'rg.exe', 2, 2)
    ] };
    recorder.attach({ runningSessions: () => 3, startedProcesses: () => processes });
    vi.advanceTimersByTime(4_000);
    idle = 1_000;
    busy = 3_000;
    app = [appProcess(1, 'Browser', 12, 200), appProcess(2, 'Tab', 24, 300), appProcess(3, 'GPU', 5, 100), appProcess(4, 'Utility', 1, 40), appProcess(5, 'Utility', 1, 20)];
    recorder.record('renderer.input-delay', 700);
    stop();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: 'host.usage', durationMs: 700, meta: {
      trigger: 'renderer.input-delay', pcThreads: CORES, windowMs: 4_000, pcCpu: 75, pcFreeMb: 1_000,
      mainCpu: 12.5, windowCpu: 25, gpuCpu: 0, helpersCpu: 0, windowMb: 300, gpuMb: 100, helpersMb: 60,
      sessionsRunning: 3, startedCount: 5, startedCpu: 38, startedMb: 1_503, gitnexusIndex: true,
      startedTopCpu: 'node.exe x2 35%, rg.exe x1 2%, claude.exe x1 1%',
      startedTopMb: 'claude.exe x1 900MB, node.exe x2 600MB, rg.exe x1 2MB'
    } });
    expect(events[0]?.meta?.mainRssMb).toBeGreaterThan(0);
    expect(events[0]?.meta?.mainHeapMb).toBeGreaterThan(0);
    // The log keeps 32 values of a line.
    expect(Object.keys(events[0]?.meta ?? {}).length).toBeLessThanOrEqual(32);
    expect(JSON.stringify(events)).not.toContain('private-canary');
  });

  it('leaves out an old process sample, and a command that only mentions an index is not one', () => {
    const recorder = create();
    let processes: ProcessList = { sampledAt: Date.now(), processes: [started(10, 'bash.exe', 0, 1, 'bash -c "echo gitnexus analyze"')] };
    recorder.attach({ runningSessions: () => 0, startedProcesses: () => processes });
    recorder.record('first', 500);
    expect(events[0]?.meta).toMatchObject({ gitnexusIndex: false, startedCount: 1 });
    vi.advanceTimersByTime(61_000);
    recorder.record('second', 500);
    expect(events[1]?.meta).not.toHaveProperty('startedCount');
    processes = { sampledAt: 0, processes: [] };
    vi.advanceTimersByTime(10_000);
    recorder.record('third', 500);
    expect(events[2]?.meta).not.toHaveProperty('startedCount');
  });

  it('is written at most once in 10 seconds, and every 5 minutes without a delay', () => {
    const recorder = create();
    const { stop } = recorder.start();
    for (let i = 0; i < 50; i++) {
      recorder.record('renderer.input-delay', 500);
      vi.advanceTimersByTime(199);
    }
    expect(events).toHaveLength(1);
    vi.advanceTimersByTime(50);
    recorder.record('renderer.input-delay', 500);
    expect(events).toHaveLength(2);
    vi.advanceTimersByTime(10 * 60_000);
    stop();
    expect(events.slice(2).map((e) => e.meta?.trigger)).toEqual(['periodic', 'periodic']);
    expect(events[2]).not.toHaveProperty('durationMs');
  });

  it('never throws into the timer or handler that asked for it', () => {
    const recorder = new LagRecorder({ emit: vi.fn() }, log, () => { throw new Error('no metrics'); });
    const { stop } = recorder.start();
    recorder.record('renderer.input-delay', 500);
    vi.advanceTimersByTime(5_000);
    stop();
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('no metrics'));
  });
});

describe('sleep', () => {
  it('is not a delay, whether the system announced it or not', () => {
    const recorder = create();
    vi.advanceTimersByTime(60_000);
    expect(recorder.sleptDuring(500)).toBe(false);
    recorder.slept();
    vi.setSystemTime(Date.now() + 9_584_592);
    expect(recorder.sleptDuring(9_584_592)).toBe(true);
    recorder.slept();
    vi.advanceTimersByTime(1_000);
    expect(recorder.sleptDuring(1_500)).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(recorder.sleptDuring(1_500)).toBe(false);
    expect(create().sleptDuring(9_584_592)).toBe(true);
  });

  it('is not a main-process stall, and a real stall gets a snapshot', () => {
    const recorder = create();
    vi.advanceTimersByTime(60_000);
    const diagnostics = { emit: vi.fn() };
    const watch = watchEventLoop(log, 250, 1000, diagnostics as never, recorder);
    vi.advanceTimersByTime(250);
    recorder.slept();
    vi.setSystemTime(Date.now() + 300_000);
    vi.advanceTimersByTime(250);
    expect(diagnostics.emit).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    vi.advanceTimersByTime(60_000);
    vi.setSystemTime(Date.now() + 2_000);
    vi.advanceTimersByTime(250);
    watch.stop();
    expect(diagnostics.emit).toHaveBeenCalledTimes(1);
    expect(events).toMatchObject([{ durationMs: 2_000, meta: { trigger: 'event_loop.stall' } }]);
  });
});
