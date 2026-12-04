import { existsSync, fsyncSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import activate from '../resources/pi/vocs-code-schedule';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, existsSync: vi.fn(fs.existsSync), fsyncSync: vi.fn(fs.fsyncSync), renameSync: vi.fn(fs.renameSync) };
});

type Pi = Parameters<typeof activate>[0];
type Execute = Parameters<Pi['registerTool']>[0]['execute'];
type Params = Parameters<Execute>[1];
const start = new Date(2026, 0, 15, 8, 30).getTime();
const minute = 60_000;
const followUp = { deliverAs: 'followUp' };
const prompt = 'Summarise test failures.';
let root: string;
let file: string;
const shutdowns: (() => void)[] = [];
const store = (): unknown => JSON.parse(readFileSync(file, 'utf8'));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  root = mkdtempSync(path.join(tmpdir(), 'vocs schedule '));
  const session = path.join(root, 'session');
  file = path.join(session, 'schedules.json');
  vi.stubEnv('VOCS_CODE_SUBAGENT_DIR', path.join(session, 'subagents'));
});

afterEach(() => {
  for (const shutdown of shutdowns.splice(0)) shutdown();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.mocked(existsSync).mockReset();
  vi.mocked(fsyncSync).mockReset();
  vi.mocked(renameSync).mockReset();
  rmSync(root, { recursive: true, force: true });
});

function setup() {
  const registerTool = vi.fn<Pi['registerTool']>();
  const registerCommand = vi.fn<Pi['registerCommand']>();
  const sendUserMessage = vi.fn<Pi['sendUserMessage']>();
  const appendEntry = vi.fn<Pi['appendEntry']>();
  const notify = vi.fn();
  const on = vi.fn<Pi['on']>();
  activate({ registerTool, registerCommand, sendUserMessage, appendEntry, on });
  const hook = (name: Parameters<Pi['on']>[0]) => {
    const handler = on.mock.calls.find(([event]) => event === name)?.[1];
    if (!handler) throw new Error(`Missing Pi hook: ${name}`);
    return handler;
  };
  const tool = registerTool.mock.calls.find(([def]) => def.name === 'schedule')?.[0];
  const command = registerCommand.mock.calls.find(([name]) => name === 'schedule')?.[1];
  if (!tool || !command) throw new Error('Missing schedule registration');
  const shutdown = hook('session_shutdown');
  shutdowns.push(shutdown);
  hook('session_start')();
  const run = (params: Params) => tool.execute('test', params).content.map(({ text }) => text).join('\n');
  return { run, add: (spec: Partial<Params>) => run({ action: 'add', name: 'CI check', prompt, ...spec }),
    list: () => run({ action: 'list' }), command: (args: string) => command.handler(args, { ui: { notify } }),
    shutdown, sendUserMessage, appendEntry, notify, promptGuidelines: tool.promptGuidelines };
}

it('adds interval, daily (today and tomorrow), and one-shot routines at the expected times', () => {
  const pi = setup();
  expect(pi.add({ every: '15m' })).toContain('Scheduled s1: CI check');
  pi.add({ at: '09:00' });
  pi.add({ at: '08:00' });
  pi.add({ in: '45m' });
  expect(store()).toEqual({ version: 1, nextId: 5, routines: [
    { id: 's1', kind: 'every', spec: '15m', nextRunAt: start + 15 * minute },
    { id: 's2', kind: 'daily', spec: '09:00', nextRunAt: new Date(2026, 0, 15, 9).getTime() },
    { id: 's3', kind: 'daily', spec: '08:00', nextRunAt: new Date(2026, 0, 16, 8).getTime() },
    { id: 's4', kind: 'once', spec: '45m', nextRunAt: start + 45 * minute }
  ].map((r) => ({ name: 'CI check', prompt, createdAt: start, runs: 0, paused: false, ...r })) });
  expect(pi.list()).toContain('s3\tCI check\tdaily 08:00\t2026-01-16 08:00\t0\tno');
  expect(vi.getTimerCount()).toBe(4);
});

it.each([
  [{}, 'exactly one'],
  [{ every: '1m', in: '10s' }, 'exactly one'],
  [{ every: '59s' }, '1m to 24h'],
  [{ every: '25h' }, '1m to 24h'],
  [{ at: '24:00' }, 'HH:MM'],
  [{ in: 'soon' }, 'valid in delay'],
  [{ every: '1m', prompt: '' }, '1–4000'],
  [{ every: '1m', prompt: 'x'.repeat(4001) }, '1–4000'],
  [{ every: '1m', name: 'x'.repeat(61) }, '1–60']
] satisfies [Partial<Params>, string][])('rejects invalid add %j (%s)', (params, error) => {
  const pi = setup();
  expect(() => pi.add(params)).toThrow(error);
  expect(existsSync(file)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('caps routines (including paused) at 20 and rejects a bad ID', () => {
  const pi = setup();
  for (let i = 0; i < 20; i++) pi.add({ every: '24h' });
  pi.run({ action: 'pause', id: 's1' });
  expect(() => pi.add({ every: '1m' })).toThrow('At most 20');
  expect(() => pi.run({ action: 'remove', id: 's0001' })).toThrow('valid routine ID');
  expect(vi.getTimerCount()).toBe(19);
});

it('fires once with followUp, records an audit entry and persists cadence', async () => {
  const pi = setup();
  pi.add({ every: '1m' });
  await vi.advanceTimersByTimeAsync(minute);
  expect(pi.sendUserMessage.mock.calls).toEqual([[prompt, followUp]]);
  expect(pi.appendEntry.mock.calls).toEqual([['schedule-fire', { id: 's1', at: start + minute }]]);
  expect(store()).toMatchObject({ routines: [{ id: 's1', runs: 1, lastRunAt: start + minute, nextRunAt: start + 2 * minute }] });
  expect(vi.getTimerCount()).toBe(1);
});

it('serializes two co-due fires through audit, delivery, and persistence', async () => {
  const pi = setup();
  pi.add({ every: '1m', prompt: 'first' });
  pi.add({ every: '1m', prompt: 'second' });
  pi.sendUserMessage.mockImplementation((text) => {
    if (text === 'second') expect(store()).toMatchObject({ routines: [{ id: 's1', runs: 1 }, { id: 's2', runs: 0 }] });
  });
  await vi.advanceTimersByTimeAsync(minute);
  expect(pi.sendUserMessage.mock.calls).toEqual([['first', followUp], ['second', followUp]]);
  const [audit1, audit2] = pi.appendEntry.mock.invocationCallOrder;
  const [send1, send2] = pi.sendUserMessage.mock.invocationCallOrder;
  expect(audit1).toBeLessThan(send1);
  expect(send1).toBeLessThan(audit2);
  expect(audit2).toBeLessThan(send2);
  expect(store()).toMatchObject({ routines: [{ id: 's1', runs: 1 }, { id: 's2', runs: 1 }] });
});

it('deletes a fired one-shot and drops expired one-shots on load, reporting them once', async () => {
  const original = setup();
  original.add({ in: '1s' });
  original.add({ in: '3s' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(original.sendUserMessage.mock.calls).toEqual([[prompt, followUp]]);
  expect(store()).toMatchObject({ routines: [{ id: 's2', kind: 'once' }] });
  original.shutdown();
  vi.setSystemTime(start + 5000);
  const reloaded = setup();
  expect(reloaded.list()).toBe('No scheduled routines.\nDropped expired one-shots: s2.');
  expect(reloaded.list()).toBe('No scheduled routines.');
  expect(store()).toMatchObject({ routines: [] });
  reloaded.shutdown();
  const reopened = setup();
  expect(reopened.list()).toBe('No scheduled routines.');
  await vi.advanceTimersByTimeAsync(minute);
  expect(reopened.sendUserMessage).not.toHaveBeenCalled();
  reopened.add({ in: '1s' });
  expect(store()).toMatchObject({ routines: [{ id: 's3' }] });
});

it('clamps a distant one-shot timer and re-arms without early delivery', async () => {
  const pi = setup();
  pi.add({ in: '600h' });
  await vi.advanceTimersByTimeAsync(2_147_483_647);
  expect(pi.sendUserMessage).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(12_516_353);
  expect(pi.sendUserMessage.mock.calls).toEqual([[prompt, followUp]]);
  expect(store()).toMatchObject({ routines: [] });
});

it('pauses, resumes on a new interval, and removes a routine', async () => {
  const pi = setup();
  pi.add({ every: '1m' });
  pi.run({ action: 'pause', id: 's1' });
  expect(pi.list()).toContain('every 1m\t—\t0\tyes');
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(2 * minute);
  expect(pi.sendUserMessage).not.toHaveBeenCalled();
  pi.run({ action: 'resume', id: 's1' });
  expect(store()).toMatchObject({ routines: [{ nextRunAt: start + 3 * minute, paused: false }] });
  await vi.advanceTimersByTimeAsync(minute);
  expect(pi.sendUserMessage).toHaveBeenCalledOnce();
  pi.run({ action: 'remove', id: 's1' });
  expect(store()).toMatchObject({ routines: [] });
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(minute);
  expect(pi.sendUserMessage).toHaveBeenCalledOnce();
});

it('clears all timers on shutdown and fences a callback already queued for firing', async () => {
  const pi = setup();
  pi.add({ every: '1m' });
  pi.add({ at: '09:00' });
  vi.advanceTimersByTime(minute);
  pi.shutdown();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60 * minute);
  expect(pi.sendUserMessage).not.toHaveBeenCalled();
});

it('round-trips future and paused routines and re-arms missed recurrences without replay', async () => {
  const first = setup();
  first.add({ every: '1m', prompt: 'interval' });
  first.add({ at: '08:31', prompt: 'daily' });
  first.add({ in: '5m', prompt: 'once' });
  first.add({ every: '1m', prompt: 'paused' });
  first.run({ action: 'pause', id: 's4' });
  first.shutdown();
  vi.setSystemTime(start + 4 * minute);
  const second = setup();
  expect(second.list()).toContain('s2\tCI check\tdaily 08:31\t2026-01-16 08:31');
  expect(store()).toMatchObject({ routines: [
    { id: 's1', nextRunAt: start + 5 * minute },
    { id: 's2', nextRunAt: new Date(2026, 0, 16, 8, 31).getTime() },
    { id: 's3', nextRunAt: start + 5 * minute },
    { id: 's4', nextRunAt: start + 5 * minute, paused: true }
  ] });
  expect(vi.getTimerCount()).toBe(3);
  await vi.advanceTimersByTimeAsync(minute - 1);
  expect(second.sendUserMessage).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(second.sendUserMessage.mock.calls).toEqual([['interval', followUp], ['once', followUp]]);
  expect(store()).toMatchObject({ nextId: 5, routines: [{ id: 's1', runs: 1 }, { id: 's2', runs: 0 }, { id: 's4', paused: true }] });
});

function expectCorruptBackup(original: string) {
  const backups = readdirSync(path.dirname(file)).filter((name) => name.startsWith('schedules.json.corrupt-'));
  expect(backups).toEqual([`schedules.json.corrupt-${new Date(start).toISOString().replaceAll(':', '-')}`]);
  expect(readFileSync(path.join(path.dirname(file), backups[0]), 'utf8')).toBe(original);
}

it.each(['not JSON', '{"version":2}'])('backs up an invalid store before replacement: %s', (invalid) => {
  mkdirSync(path.dirname(file));
  writeFileSync(file, invalid);
  const pi = setup();
  expect(pi.list()).toContain('corrupt');
  expect(pi.list()).toBe('No scheduled routines.');
  expect(readFileSync(file, 'utf8')).toBe(invalid);
  pi.add({ every: '1m' });
  expect(store()).toMatchObject({ version: 1, nextId: 2, routines: [{ id: 's1' }] });
  expectCorruptBackup(invalid);
});

it('salvages both valid routines, reports corruption once, and backs up the original', async () => {
  const original = setup();
  original.add({ every: '1m', name: 'First' });
  original.add({ at: '09:00', name: 'Second' });
  original.shutdown();
  const { version, nextId, routines } = JSON.parse(readFileSync(file, 'utf8'));
  const corrupt = JSON.stringify({ version, nextId, routines: [routines[0], null, routines[1]] });
  writeFileSync(file, corrupt);
  const pi = setup();
  await pi.command('');
  expect(pi.notify).toHaveBeenCalledOnce();
  const [[notice]] = pi.notify.mock.calls;
  expect(notice).toContain('s1\tFirst');
  expect(notice).toContain('s2\tSecond');
  expect(notice).toContain('corrupt');
  expect(pi.list()).not.toContain('corrupt');
  pi.add({ every: '2m' });
  expectCorruptBackup(corrupt);
  expect(store()).toMatchObject({ routines: [{ id: 's1' }, { id: 's2' }, { id: 's3' }] });
});

it('salvages the first routine per ID and backs up the duplicate store', () => {
  const original = setup();
  original.add({ every: '1m', name: 'First' });
  original.add({ every: '2m', name: 'Second' });
  original.shutdown();
  const { version, nextId, routines } = JSON.parse(readFileSync(file, 'utf8'));
  const corrupt = JSON.stringify({ version, nextId, routines: [routines[0], { ...routines[0], name: 'Duplicate' }, routines[1]] });
  writeFileSync(file, corrupt);

  const pi = setup();
  const list = pi.list();
  expect(list).not.toContain('Duplicate');
  expect(list).toContain('s1\tFirst');
  expect(list).toContain('s2\tSecond');
  expect(list).toContain('corrupt');
  expect(pi.list()).not.toContain('corrupt');
  pi.run({ action: 'remove', id: 's1' });
  expectCorruptBackup(corrupt);
  expect(store()).toEqual({ version, nextId, routines: [routines[1]] });
  const remaining = pi.list();
  expect(remaining).not.toContain('s1\t');
  expect(remaining).toContain('s2\tSecond');
});

it('repairs a stale nextId without losing routines or reusing IDs', () => {
  const original = setup();
  original.add({ every: '1m' });
  original.shutdown();
  const { version, routines } = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ version, nextId: 1, routines: [{ ...routines[0], id: 's7' }] }));
  const pi = setup();
  expect(pi.list()).toContain('s7\tCI check');
  expect(pi.add({ every: '2m' })).toContain('Scheduled s8');
  expect(store()).toMatchObject({ nextId: 9, routines: [{ id: 's7' }, { id: 's8' }] });
});

it('leaves the previous store intact and removes the temp file when fsync fails', () => {
  const pi = setup();
  pi.add({ every: '1m' });
  const before = readFileSync(file, 'utf8');
  vi.mocked(fsyncSync).mockImplementationOnce(() => { throw new Error('fsync failed'); });
  expect(() => pi.add({ every: '2m' })).toThrow('fsync failed');
  expect(readFileSync(file, 'utf8')).toBe(before);
  expect(store()).toMatchObject({ nextId: 2, routines: [{ id: 's1' }] });
  expect(readdirSync(path.dirname(file))).toEqual(['schedules.json']);
  expect(pi.add({ every: '2m' })).toContain('Scheduled s2');
});

it('retries a transient rename lock after flushing the temp file', () => {
  const pi = setup();
  const sync = vi.mocked(fsyncSync);
  const rename = vi.mocked(renameSync).mockImplementationOnce(() => {
    throw Object.assign(new Error('transient lock'), { code: 'EBUSY' });
  });
  pi.add({ every: '1m' });
  expect(sync).toHaveBeenCalledOnce();
  expect(rename).toHaveBeenCalledTimes(2);
  expect(sync.mock.invocationCallOrder[0]).toBeLessThan(rename.mock.invocationCallOrder[0]);
  expect(store()).toMatchObject({ routines: [{ id: 's1' }] });
});

it('logs a re-arm failure without poisoning later fires', async () => {
  const pi = setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  pi.add({ every: '1m', prompt: 'first' });
  pi.add({ every: '2m', prompt: 'second' });
  pi.sendUserMessage.mockImplementationOnce(() => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => { throw new Error('re-arm failed'); });
  });
  await vi.advanceTimersByTimeAsync(2 * minute);
  expect(log).toHaveBeenCalledOnce();
  expect(pi.sendUserMessage.mock.calls).toEqual([['first', followUp], ['second', followUp]]);
});

it.each(['add', 'resume'] as const)('fires a daily routine at exactly HH:MM on %s, then re-arms for tomorrow', async (action) => {
  const pi = setup();
  if (action === 'resume') {
    pi.add({ at: '08:31' });
    pi.run({ action: 'pause', id: 's1' });
  }
  vi.setSystemTime(start + minute);
  if (action === 'add') pi.add({ at: '08:31' });
  else pi.run({ action: 'resume', id: 's1' });
  expect(store()).toMatchObject({ routines: [{ nextRunAt: start + minute }] });
  await vi.advanceTimersByTimeAsync(1);
  expect(pi.sendUserMessage.mock.calls).toEqual([[prompt, followUp]]);
  expect(store()).toMatchObject({ routines: [{ nextRunAt: new Date(2026, 0, 16, 8, 31).getTime() }] });
});

it('points the schedule prompt guideline at an existing skill', () => {
  const { promptGuidelines } = setup();
  const skill = promptGuidelines.join('\n').match(/Before using schedule, read (.+)\.$/m)?.[1];
  expect(skill).toBe(path.resolve('resources', 'skills', 'schedule', 'SKILL.md'));
  expect(skill && existsSync(skill)).toBe(true);
});

it('logs the missing skill at the only supported path', () => {
  const skill = path.resolve('resources', 'skills', 'schedule', 'SKILL.md');
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(existsSync).mockReturnValueOnce(false);
  setup();
  expect(vi.mocked(existsSync).mock.calls).toEqual([[skill]]);
  expect(log.mock.calls).toEqual([[`schedule: skill not found at ${skill}`]]);
});

it('/schedule lists without a turn or a store write even with mutation-like arguments', async () => {
  const pi = setup();
  pi.add({ every: '1m' });
  const before = readFileSync(file, 'utf8');
  await pi.command('remove s1');
  expect(pi.notify.mock.calls).toEqual([[pi.list(), 'info']]);
  expect(pi.sendUserMessage).not.toHaveBeenCalled();
  expect(readFileSync(file, 'utf8')).toBe(before);
});

it('keeps firing at the normal cadence after a timer persistence error', async () => {
  const pi = setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  pi.add({ every: '1m' });
  rmSync(file);
  mkdirSync(file); // Atomic rename now fails without depending on file permissions.
  await vi.advanceTimersByTimeAsync(minute);
  expect(pi.sendUserMessage).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledOnce();
  rmSync(file, { recursive: true });
  await vi.advanceTimersByTimeAsync(minute);
  expect(pi.sendUserMessage).toHaveBeenCalledTimes(2);
  expect(store()).toMatchObject({ routines: [{ runs: 2, nextRunAt: start + 3 * minute }] });
});
