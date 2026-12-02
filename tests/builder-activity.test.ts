import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBuilderActivityReader, readBuilderStatusFiles } from '../src/main/builder-activity';
import * as gitExec from '../src/main/git/exec';

const now = Date.parse('2026-12-01T12:00:00Z');
const startedAt = now - 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const lead = { id: 's_lead', cwd: 'G:/Repo/worktrees/lead' };
const other = { id: 's_other', cwd: 'G:/Repo/worktrees/other' };
const creation = startedAt + 2000;
// builders.mjs uses UTC DateTime.Ticks (100 ns since year 1), not ticks since 1601.
const windowsToken = `windows:${621355968000000000n + BigInt(creation) * 10_000n + 1230n}`;
const record = { processStartTime: windowsToken, id: 'b1', slice: 'S3', branch: 'builder/s3', pid: 123, startedAt: iso(startedAt), status: 'running', endedAt: null, leadSession: lead.id,
  leadCwd: other.cwd, worktree: 'G:/Repo/builders/s3', log: 'G:/logs/b1.log', command: 'node private-command' };
const live = new Map([[123, creation]]);
const psStart = () => new Date(creation).toString().replace(/^(\w+) (\w+) (\d+) (\d+) (\S+).*$/, '$1 $2 $3 $5 $4');
const bootId = 'fa8e82a2-9696-4db3-91db-3a727c008ca3';

describe('Builder activity reader', () => {
  let checkout: string;
  let runDir: string;
  beforeEach(async () => {
    checkout = await mkdtemp(path.join(os.tmpdir(), 'vocs-builder-activity-'));
    runDir = path.join(checkout, '.vocs-code', 'playbooks', 'builders', 'run1');
    await mkdir(runDir, { recursive: true });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(checkout, { recursive: true, force: true });
  });

  const write = (patch: Record<string, unknown> = {}) => writeFile(path.join(runDir, 'b1.json'), JSON.stringify({ ...record, ...patch }));
  function reader(platform: NodeJS.Platform = 'win32', clock = () => now) {
    const resolveCheckout = vi.fn(async (cwd: string) => cwd === '/not-a-repo' ? undefined : checkout);
    const readStatusFiles = vi.fn(readBuilderStatusFiles);
    const read = createBuilderActivityReader({ resolveCheckout, readStatusFiles, now: clock, platform,
      ...platform === 'linux' && { linuxClock: async () => ({ bootId, bootSeconds: BigInt(creation / 1000 - 17), ticksPerSecond: 100n }) } });
    return { read, resolveCheckout, readStatusFiles };
  }

  it('attributes one remote-safe item by session ID and scans a shared checkout once per sample', async () => {
    await write();
    await writeFile(path.join(runDir, 'broken.json'), '{');
    await mkdir(path.join(runDir, 'not-a-file.json'));
    const { read, resolveCheckout, readStatusFiles } = reader();
    const sessions = [lead, other, { id: 'archive', cwd: 'G:/archive', archived: true }, { id: 'no-repo', cwd: '/not-a-repo' }];
    const expected = new Map([[lead.id, [{ id: 'builder:run1/b1', kind: 'builder', label: 'S3 · builder/s3', detail: 'running', startedAt }]]]);
    expect(await read(sessions, live)).toEqual(expected);
    expect(await read(sessions, live)).toEqual(expected);
    expect(resolveCheckout.mock.calls).toEqual([[lead.cwd], [other.cwd], ['/not-a-repo']]);
    expect(readStatusFiles).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['dead PID', {}, new Map()],
    ['same PID restarted 60 s later', { startedAt: iso(startedAt - 5000), processStartTime: `windows:${621355968000000000n + BigInt(creation - 60_000) * 10_000n}` }, live],
    ['missing identity', { processStartTime: undefined }, live],
    ['unknown identity', { processStartTime: 'unknown:token' }, live],
    ['malformed identity', { processStartTime: 'windows:not-a-timestamp' }, live],
    ['Windows identity outside millisecond rounding', {}, new Map([[123, creation + 2]])],
    ['PID started long before the record', {}, new Map([[123, startedAt - 180_000]])],
    ['process started after recorded end', { endedAt: iso(startedAt + 1000) }, live],
    ['record was written in the future', { startedAt: iso(now + 1000) }, live],
    ['done', { status: 'done' }, live],
    ['failed', { status: 'failed' }, live]
  ] as const)('ignores %s', async (_reason, patch, snapshot) => {
    await write(patch);
    expect(await reader().read([lead], snapshot)).toEqual(new Map());
  });

  it('matches the recorded POSIX epoch in both app timezones and rejects PID reuse', async () => {
    // A supervisor launched under UTC wrote this timezone-less token alongside its epoch.
    await write({ processStartTime: 'posix:Tue Dec  1 11:59:02 2026', processStartedAt: creation + 999 });
    const { read } = reader('darwin');
    const previousTz = process.env.TZ;
    try {
      for (const tz of ['UTC', 'America/Los_Angeles']) {
        process.env.TZ = tz;
        expect((await read([lead], live)).get(lead.id), tz).toHaveLength(1);
        expect(await read([lead], new Map([[123, creation + 1000]])), tz).toEqual(new Map());
      }
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('uses the Windows epoch with one millisecond of tolerance, not the token', async () => {
    await write({ processStartTime: 'windows:0', processStartedAt: creation + 1 });
    const { read } = reader();
    expect((await read([lead], live)).get(lead.id)).toHaveLength(1);
    expect(await read([lead], new Map([[123, creation - 1]]))).toEqual(new Map());
  });

  it.each([null, 'not an epoch'])('rejects an invalid epoch (%s) rather than falling back to the token', async (processStartedAt) => {
    await write({ processStartedAt });
    expect(await reader().read([lead], live)).toEqual(new Map());
  });

  it('retains legacy POSIX token matching when the epoch field is absent', async () => {
    const { read } = reader('darwin');
    await write({ processStartTime: `posix:${psStart()}` });
    expect((await read([lead], live)).get(lead.id)).toHaveLength(1);
    expect(await read([lead], new Map([[123, creation + 1000]]))).toEqual(new Map());
  });

  it('matches Linux boot-relative ticks to the ps creation second and rejects a previous boot', async () => {
    const { read } = reader('linux');
    await write({ processStartTime: `linux:${bootId}:1787` });
    expect((await read([lead], live)).get(lead.id)).toHaveLength(1);
    expect(await read([lead], new Map([[123, creation + 60_000]]))).toEqual(new Map());
    await write({ processStartTime: 'linux:1f0b64de-c55c-4d09-bf0b-071806a97832:1787' });
    expect(await read([lead], live)).toEqual(new Map());
  });

  it('keeps the Linux boot-ID check when matching the epoch', async () => {
    const { read } = reader('linux');
    await write({ processStartTime: `linux:${bootId}:0`, processStartedAt: creation });
    expect((await read([lead], live)).get(lead.id)).toHaveLength(1);
    await write({ processStartTime: 'linux:1f0b64de-c55c-4d09-bf0b-071806a97832:100', processStartedAt: creation });
    expect(await read([lead], live)).toEqual(new Map());
  });

  it('evicts archived and removed session cwds even on a checkout-scoped scan', async () => {
    const { read, resolveCheckout } = reader();
    const retained = { id: 's_retained', cwd: 'G:/Repo/worktrees/retained' };
    await read([lead, other, retained], live);
    await read([{ ...lead, archived: true }, retained], live, retained.cwd);
    await read([lead, other, retained], live);
    expect(resolveCheckout.mock.calls).toEqual([[lead.cwd], [other.cwd], [retained.cwd], [lead.cwd], [other.cwd]]);
  });

  it('refreshes cached checkout misses and hits after ten minutes', async () => {
    await write();
    let time = now;
    const ttl = 10 * 60_000;
    const { read, resolveCheckout } = reader('win32', () => time);
    resolveCheckout.mockResolvedValue(undefined);
    expect(await read([lead], live)).toEqual(new Map());
    resolveCheckout.mockResolvedValue(checkout);
    time += ttl - 1;
    expect(await read([lead], live)).toEqual(new Map());
    expect(resolveCheckout).toHaveBeenCalledTimes(1);
    time += 1;
    expect((await read([lead], live)).get(lead.id)).toHaveLength(1);
    resolveCheckout.mockResolvedValue(undefined);
    time += ttl;
    expect(await read([lead], live)).toEqual(new Map());
    expect(resolveCheckout).toHaveBeenCalledTimes(3);
  });

  it('does not reread unchanged records, including terminal ones, but picks up changes', async () => {
    const readFile = vi.spyOn(gitExec, 'readCapped');
    await write({ status: 'done' });
    await writeFile(path.join(runDir, 'b2.json'), JSON.stringify({ ...record, id: 'b2' }));
    const { read } = reader();
    expect((await read([lead], live)).get(lead.id)).toHaveLength(1);
    expect((await read([lead], live)).get(lead.id)).toHaveLength(1);
    expect(readFile).toHaveBeenCalledTimes(2);
    await write();
    expect((await read([lead], live)).get(lead.id)).toHaveLength(2);
    expect(readFile).toHaveBeenCalledTimes(3);
  });

  it.each([lead.id, 's_unknown'])('does not fall back to cwd for explicit Lead %s', async (leadSession) => {
    await write({ leadSession });
    expect(await reader().read([{ ...lead, archived: true }, other], live)).toEqual(new Map());
  });

  it('falls back only without a Lead ID, normalizes Windows paths, and ignores ambiguity', async () => {
    await write({ leadSession: undefined, leadCwd: 'g:\\repo\\worktrees\\other\\', status: 'stalled' });
    const { read } = reader('win32');
    const sessions = [{ ...lead, archived: true }, other, { ...other, id: 'archived-other', archived: true }];
    expect(await read(sessions, live)).toEqual(new Map([[other.id, [expect.objectContaining({ detail: 'stalled' })]]]));
    expect(await read([...sessions, { ...other, id: 'ambiguous' }], live)).toEqual(new Map());
    await write({ leadSession: undefined, leadCwd: 'g:\\repo\\worktrees\\other\\', processStartTime: `posix:${psStart()}` });
    expect(await reader('darwin').read(sessions, live)).toEqual(new Map());
  });
});
