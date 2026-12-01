import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBuilderActivityReader, readBuilderStatusFiles } from '../src/main/builder-activity';

const now = Date.parse('2026-12-01T12:00:00Z');
const startedAt = now - 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const lead = { id: 's_lead', cwd: 'G:/Repo/worktrees/lead' };
const other = { id: 's_other', cwd: 'G:/Repo/worktrees/other' };
const record = { id: 'b1', slice: 'S3', branch: 'builder/s3', pid: 123, startedAt: iso(startedAt), status: 'running', endedAt: null, leadSession: lead.id,
  leadCwd: other.cwd, worktree: 'G:/Repo/builders/s3', log: 'G:/logs/b1.log', command: 'node private-command' };
const live = new Map([[123, startedAt + 2000]]);

describe('Builder activity reader', () => {
  let checkout: string;
  let runDir: string;
  beforeEach(async () => {
    checkout = await mkdtemp(path.join(os.tmpdir(), 'vocs-builder-activity-'));
    runDir = path.join(checkout, '.vocs-code', 'playbooks', 'builders', 'run1');
    await mkdir(runDir, { recursive: true });
  });
  afterEach(async () => { await rm(checkout, { recursive: true, force: true }); });

  const write = (patch: Record<string, unknown> = {}) => writeFile(path.join(runDir, 'b1.json'), JSON.stringify({ ...record, ...patch }));
  function reader(platform: NodeJS.Platform = 'linux') {
    const resolveCheckout = vi.fn(async (cwd: string) => cwd === '/not-a-repo' ? undefined : checkout);
    const readStatusFiles = vi.fn(readBuilderStatusFiles);
    const read = createBuilderActivityReader({ resolveCheckout, readStatusFiles, now: () => now, platform });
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
    ['PID reused much later', { startedAt: iso(now - 300_000) }, live],
    ['PID started long before the record', {}, new Map([[123, startedAt - 180_000]])],
    ['process started after recorded end', { endedAt: iso(startedAt + 1000) }, live],
    ['record was written in the future', { startedAt: iso(now + 1000) }, live],
    ['done', { status: 'done' }, live],
    ['failed', { status: 'failed' }, live]
  ] as const)('ignores %s', async (_reason, patch, snapshot) => {
    await write(patch);
    expect(await reader().read([lead], snapshot)).toEqual(new Map());
  });

  it('falls back from an archived Lead by unique cwd, normalizes Windows paths, and ignores ambiguity', async () => {
    await write({ leadCwd: 'g:\\repo\\worktrees\\other\\', status: 'stalled' });
    const { read } = reader('win32');
    const sessions = [{ ...lead, archived: true }, other, { ...other, id: 'archived-other', archived: true }];
    expect(await read(sessions, live)).toEqual(new Map([[other.id, [expect.objectContaining({ detail: 'stalled' })]]]));
    expect(await read([...sessions, { ...other, id: 'ambiguous' }], live)).toEqual(new Map());
    expect(await reader('linux').read(sessions, live)).toEqual(new Map());
  });
});
