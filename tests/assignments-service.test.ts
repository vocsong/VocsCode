/**
 * AssignmentService against a temp folder: one Classic Assignment per mission however often the
 * mission reports, rev +1 per saved change with a matching audit line, a reload that finds every
 * Assignment again, a failed write that changes nothing and is repaired by the next report, a lost
 * audit line that shows as a rev gap, and month-sized retention that never rewrites a line.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { AssignmentService, statusOfMission } from '../src/main/assignments/service';
import type { Logger } from '../src/main/log';
import type { MissionRecord } from '../src/main/mission-mode/record';
import type { MissionState } from '../src/shared/mission-mode';

// Pass-through, except that a test can make the next record write or audit append fail.
const disk = vi.hoisted(() => ({ failRecord: 0, failAppend: 0 }));
vi.mock('../src/main/util/fs', async (original) => {
  const real = await original<typeof import('../src/main/util/fs')>();
  return {
    ...real,
    writeJson: vi.fn((file: string, data: unknown, opts?: { mode?: number }) => {
      if (disk.failRecord > 0 && file.includes(`${path.sep}records${path.sep}`)) {
        disk.failRecord--;
        return Promise.reject(new Error('disk full'));
      }
      return real.writeJson(file, data, opts);
    }),
    appendLine: vi.fn((file: string, line: string) => {
      if (disk.failAppend > 0) {
        disk.failAppend--;
        return Promise.reject(new Error('disk full'));
      }
      return real.appendLine(file, line);
    })
  };
});

let tmp: string;
let dir: string;
let clock: number;
let log: Mock<Logger>;
let changed: Mock<() => void>;

const DAY = 86_400_000;

function service(): AssignmentService {
  return new AssignmentService({ dir, log, changed, now: () => clock });
}

function mission(state: MissionState, over: Partial<MissionRecord> = {}): MissionRecord {
  return {
    v: 1,
    id: 'm_one',
    leadId: 's_lead',
    createdAt: Date.UTC(2026, 10, 1),
    updatedAt: Date.UTC(2026, 10, 1),
    state,
    projectRoot: 'C:/work/app',
    git: true,
    baseBranch: 'develop',
    leadBranch: 'mission/add-limiter',
    leadWorktree: 'C:/work/app/.vocs-code/worktrees/add-limiter',
    leadWorktreeOwned: true,
    builders: [],
    inbox: { lead: [], builders: {} },
    ...over
  };
}

const auditText = async () => {
  const names = await fs.readdir(path.join(dir, 'audit')).catch(() => [] as string[]);
  return (await Promise.all(names.sort().map((n) => fs.readFile(path.join(dir, 'audit', n), 'utf8')))).join('');
};

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-assignments-')));
  dir = path.join(tmp, 'assignments');
  clock = Date.UTC(2026, 10, 28, 9);
  log = vi.fn<Logger>();
  changed = vi.fn<() => void>();
  disk.failRecord = 0;
  disk.failAppend = 0;
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('one Assignment per mission', () => {
  it('creates a Classic Assignment carrying the request when the mission starts, and ignores repeats', async () => {
    const svc = service();
    svc.missionChanged(mission('running'), { title: 'Add a rate limiter', brief: 'Add a rate limiter to the API' });
    svc.missionChanged(mission('running'), { title: 'ignored' });
    svc.missionChanged(mission('running'), { title: 'ignored' });
    await svc.idle();
    const list = svc.list();
    expect(list).toHaveLength(1);
    const a = svc.get(list[0].id)!;
    expect(a).toMatchObject({
      rev: 1,
      title: 'Add a rate limiter',
      brief: 'Add a rate limiter to the API',
      source: { kind: 'mission' },
      preset: { id: 'classic', version: 1 },
      status: 'running',
      queue: 'running',
      projectRoot: 'C:/work/app',
      baseBranch: 'develop',
      branch: 'mission/add-limiter',
      runs: [{ missionId: 'm_one', leadId: 's_lead', startedAt: Date.UTC(2026, 10, 1) }]
    });
    expect(a.runs[0].endedAt).toBeUndefined();
    // The list stays light: the brief is only in the detail.
    expect(list[0]).not.toHaveProperty('brief');
    const detail = (await svc.detail(a.id))!;
    expect(detail.events.map((e) => [e.type, e.rev, e.actor.kind, e.to])).toEqual([
      ['assignment.created', 1, 'owner', 'running'],
      ['run.started', 1, 'owner', undefined]
    ]);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('follows the mission state by state, +1 rev and one audit line per saved change', async () => {
    const svc = service();
    svc.missionChanged(mission('running'), { title: 'Limiter', brief: 'Add a limiter' });
    for (const [state, over] of [
      ['waiting_user', {}],
      ['running', {}],
      ['pr_open', { pr: { url: 'https://github.com/o/r/pull/7', number: 7 } }],
      ['pr_open', { pr: { url: 'https://github.com/o/r/pull/7', number: 7, lastPushedSha: 'abc' } }],
      ['ended', { pr: { url: 'https://github.com/o/r/pull/7', number: 7 }, prOutcome: 'merged' }]
    ] as const) {
      svc.missionChanged(mission(state, over), { title: 'ignored' });
    }
    await svc.idle();
    const [a] = svc.list();
    expect(a).toMatchObject({ rev: 5, status: 'merged', queue: 'done', pr: { url: 'https://github.com/o/r/pull/7', outcome: 'merged' } });
    expect(a.runs[0].endedAt).toBe(clock);
    const events = (await svc.detail(a.id))!.events;
    expect(events.map((e) => [e.type, e.rev, e.from, e.to, e.actor.kind])).toEqual([
      ['assignment.created', 1, undefined, 'running', 'owner'],
      ['run.started', 1, undefined, undefined, 'owner'],
      ['assignment.status', 2, 'running', 'needs_you', 'app'],
      ['assignment.status', 3, 'needs_you', 'running', 'app'],
      ['assignment.status', 4, 'running', 'pr_open', 'app'],
      ['pr.linked', 4, undefined, undefined, 'app'],
      // GitHub reported the merge.
      ['assignment.status', 5, 'pr_open', 'merged', 'github']
    ]);
    // Ids, states and links only: the request never reaches the log.
    expect(await auditText()).not.toContain('Add a limiter');
  });

  it('maps every mission state, and an ended record without an outcome uses the one it is given', () => {
    expect((['running', 'waiting_user', 'interrupted', 'pr_open', 'done_local', 'stopped'] as const).map((s) => statusOfMission(s))).toEqual(['running', 'needs_you', 'interrupted', 'pr_open', 'done_local', 'stopped']);
    expect(statusOfMission('ended', 'merged')).toBe('merged');
    expect(statusOfMission('ended', 'closed')).toBe('closed');
  });

  it('records a legacy ended mission with the outcome its Lead shows', async () => {
    const svc = service();
    svc.missionChanged(mission('ended', { pr: { url: 'https://github.com/o/r/pull/9' } }), { title: 'Old work', prOutcome: 'closed' });
    await svc.idle();
    expect(svc.list()[0]).toMatchObject({ status: 'closed', source: { kind: 'backfill' }, pr: { outcome: 'closed' } });
  });

  it('keeps the latest check run and logs one line per run, naming only the commit and outcome', async () => {
    const svc = service();
    const run = (runId: string, outcome: 'pass' | 'fail') => ({
      runId, sha: 'c'.repeat(40), policyDigest: 'd'.repeat(64), startedAt: 1, finishedAt: 2, outcome,
      results: [{ id: 'unit', required: true, status: outcome === 'pass' ? 'PASS' as const : 'FAIL' as const, exitCode: outcome === 'pass' ? 0 : 1 }]
    });
    svc.missionChanged(mission('running'), { title: 'Limiter', brief: 'Add a limiter' });
    svc.missionChanged(mission('running', { checks: run('cr_1', 'fail') }), { title: 'ignored' });
    // The same run reported again (another record change) adds nothing.
    svc.missionChanged(mission('running', { checks: run('cr_1', 'fail') }), { title: 'ignored' });
    svc.missionChanged(mission('running', { checks: run('cr_2', 'pass') }), { title: 'ignored' });
    await svc.idle();
    const [a] = svc.list();
    expect(a).toMatchObject({ rev: 3, checks: { runId: 'cr_2', outcome: 'pass' } });
    const lines = (await svc.detail(a.id))!.events.filter((e) => e.type === 'checks.recorded');
    expect(lines.map((e) => [e.rev, e.sha, e.outcome, e.actor.kind])).toEqual([[2, 'c'.repeat(40), 'fail', 'app'], [3, 'c'.repeat(40), 'pass', 'app']]);
    expect(await auditText()).not.toContain('unit');
  });

  it('stops the Assignment when its Lead session is deleted, saying so in the log', async () => {
    const svc = service();
    svc.missionChanged(mission('running'), { title: 'Limiter', brief: 'Add a limiter' });
    svc.missionRemoved(mission('running'));
    await svc.idle();
    const [a] = svc.list();
    expect(a).toMatchObject({ status: 'stopped', queue: 'done', rev: 2 });
    expect(a.runs[0].endedAt).toBe(clock);
    const last = (await svc.detail(a.id))!.events.at(-1)!;
    expect(last).toMatchObject({ type: 'run.removed', reason: 'lead_deleted', actor: { kind: 'owner' }, from: 'running', to: 'stopped', rev: 2 });
  });
});

describe('persistence', () => {
  it('finds every Assignment again after a restart instead of creating a second one', async () => {
    const first = service();
    first.missionChanged(mission('running'), { title: 'Limiter', brief: 'Add a limiter' });
    first.missionChanged(mission('running', { id: 'm_two', leadId: 's_two', leadBranch: 'mission/notes' }), { title: 'Notes', brief: 'Write notes' });
    await first.idle();
    const ids = first.list().map((a) => a.id).sort();

    const second = service();
    await second.load();
    expect(second.list().map((a) => a.id).sort()).toEqual(ids);
    // Startup recovery reports each mission again, now interrupted.
    second.missionChanged(mission('interrupted'), { title: 'ignored' });
    second.missionChanged(mission('interrupted', { id: 'm_two', leadId: 's_two', leadBranch: 'mission/notes' }), { title: 'ignored' });
    await second.idle();
    expect(second.list()).toHaveLength(2);
    expect(second.list().map((a) => [a.title, a.status, a.rev]).sort()).toEqual([['Limiter', 'interrupted', 2], ['Notes', 'interrupted', 2]]);
    expect(second.forMission('m_one')!.brief).toBe('Add a limiter');
  });

  it('backfills a mission that started before Assignments existed', async () => {
    const svc = service();
    svc.missionChanged(mission('pr_open', { pr: { url: 'https://github.com/o/r/pull/3' } }), { title: 'Pager' });
    await svc.idle();
    const a = svc.forMission('m_one')!;
    expect(a).toMatchObject({ title: 'Pager', source: { kind: 'backfill' }, status: 'pr_open', queue: 'needs_you', pr: { url: 'https://github.com/o/r/pull/3' } });
    expect(a.brief).toBeUndefined();
    expect((await svc.detail(a.id))!.events.map((e) => [e.type, e.actor.kind, e.reason])).toEqual([
      ['assignment.created', 'app', 'backfill'],
      ['run.started', 'app', undefined],
      ['pr.linked', 'app', undefined]
    ]);
  });

  it('skips an unreadable record and still loads the others', async () => {
    const svc = service();
    svc.missionChanged(mission('running'), { title: 'Limiter', brief: 'Add a limiter' });
    await svc.idle();
    await fs.writeFile(path.join(dir, 'records', 'a_broken1.json'), '{ not json');
    await fs.writeFile(path.join(dir, 'records', 'a_wrongid.json'), JSON.stringify({ ...JSON.parse(await fs.readFile(path.join(dir, 'records', `${svc.list()[0].id}.json`), 'utf8')), id: 'a_other' }));
    const reloaded = service();
    await reloaded.load();
    expect(reloaded.list().map((a) => a.title)).toEqual(['Limiter']);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('a_wrongid.json is not a readable Assignment'));
  });

  it('changes nothing when the record cannot be written, and the next report repairs it with the request intact', async () => {
    const svc = service();
    disk.failRecord = 1;
    svc.missionChanged(mission('running'), { title: 'Limiter', brief: 'Add a limiter' });
    await svc.idle();
    expect(svc.list()).toEqual([]);
    expect(await auditText()).toBe('');
    expect(changed).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('disk full'));

    svc.missionChanged(mission('waiting_user'), { title: 'ignored' });
    await svc.idle();
    expect(svc.list()).toHaveLength(1);
    expect(svc.forMission('m_one')).toMatchObject({ rev: 1, status: 'needs_you', title: 'Limiter', brief: 'Add a limiter', source: { kind: 'mission' } });

    // A failed update keeps the saved state; the record on disk agrees.
    disk.failRecord = 1;
    svc.missionChanged(mission('running'), { title: 'ignored' });
    await svc.idle();
    const id = svc.list()[0].id;
    expect(svc.get(id)).toMatchObject({ rev: 1, status: 'needs_you' });
    expect(JSON.parse(await fs.readFile(path.join(dir, 'records', `${id}.json`), 'utf8'))).toMatchObject({ rev: 1, status: 'needs_you' });
  });

  it('keeps the saved change when an audit line is lost, leaving a visible rev gap', async () => {
    const svc = service();
    svc.missionChanged(mission('running'), { title: 'Limiter', brief: 'Add a limiter' });
    await svc.idle();
    disk.failAppend = 1;
    svc.missionChanged(mission('waiting_user'), { title: 'ignored' });
    await svc.idle();
    svc.missionChanged(mission('running'), { title: 'ignored' });
    await svc.idle();
    const a = svc.list()[0];
    expect(a).toMatchObject({ rev: 3, status: 'running' });
    expect((await svc.detail(a.id))!.events.map((e) => e.rev)).toEqual([1, 1, 3]);
    expect(log).toHaveBeenCalledWith('warn', expect.stringMatching(/could not append assignment\.status .* \(rev 2\)/));
  });
});

describe('audit retention', () => {
  it('expires whole months older than the window and never rewrites a kept line', async () => {
    clock = Date.UTC(2026, 3, 10); // April 2026
    const svc = service();
    svc.missionChanged(mission('running'), { title: 'Old', brief: 'Old work' });
    await svc.idle();
    clock = Date.UTC(2026, 9, 3); // October 2026
    svc.missionChanged(mission('waiting_user'), { title: 'ignored' });
    await svc.idle();
    const october = await fs.readFile(path.join(dir, 'audit', '2026-10.jsonl'), 'utf8');
    expect(await fs.readdir(path.join(dir, 'audit'))).toEqual(['2026-04.jsonl', '2026-10.jsonl']);

    // 28 Nov 2026: April ended more than 180 days ago, October did not.
    clock = Date.UTC(2026, 10, 28);
    const reloaded = service();
    await reloaded.load();
    expect(await fs.readdir(path.join(dir, 'audit'))).toEqual(['2026-10.jsonl']);
    expect(await fs.readFile(path.join(dir, 'audit', '2026-10.jsonl'), 'utf8')).toBe(october);
    // The Assignment itself is kept; only its expired history is gone.
    const a = reloaded.list()[0];
    expect(a).toMatchObject({ title: 'Old', rev: 2 });
    expect((await reloaded.detail(a.id))!.events.map((e) => e.rev)).toEqual([2]);

    // Appending later leaves the kept lines byte-for-byte as they were.
    reloaded.missionChanged(mission('running'), { title: 'ignored' });
    await reloaded.idle();
    const after = await fs.readFile(path.join(dir, 'audit', '2026-11.jsonl'), 'utf8');
    expect(after.trim().split('\n')).toHaveLength(1);
    expect(await fs.readFile(path.join(dir, 'audit', '2026-10.jsonl'), 'utf8')).toBe(october);
  });

  it('keeps a month that ended less than the window ago', async () => {
    clock = Date.UTC(2026, 4, 31); // May 2026, ends 1 June
    const svc = service();
    svc.missionChanged(mission('running'), { title: 'May', brief: 'May work' });
    await svc.idle();
    clock = Date.UTC(2026, 5, 1) + 179 * DAY;
    await service().load();
    expect(await fs.readdir(path.join(dir, 'audit'))).toEqual(['2026-05.jsonl']);
    clock = Date.UTC(2026, 5, 1) + 181 * DAY;
    const later = service();
    await later.load();
    expect(await fs.readdir(path.join(dir, 'audit'))).toEqual([]);
  });
});
