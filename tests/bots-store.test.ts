/** Saved bots: failed writes, unreadable files, the v0.4 preview format, and the owner's actions on them. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordDecision } from '../src/main/bots/recaps';
import { BotStore, COPY_EVERY_MS, emptyState, profileSchema } from '../src/main/bots/store';
import type { BotProfile } from '../src/shared/bots';
import { closeWorlds, git, makeWorld, there, withJob } from './support/bots';
import { injectDiskFull } from './support/disk-full';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const dirs: string[] = [];
async function home(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bot-store-'));
  dirs.push(dir);
  return dir;
}
const addSchedule = (store: BotStore, id: string) => store.update((draft) => { draft.schedules.push(id); });

afterEach(async () => {
  vi.restoreAllMocks();
  await closeWorlds();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('the saved file', () => {
  it('serializes interleaved job recaps independently of wake delivery, cleanup and restart', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    const dir = await home();
    const store = new BotStore(dir);
    const job = { botId: bot.id, brief: 'private', projectRoot: dir, createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} };
    await store.update((draft) => {
      draft.bots.push(bot, { ...bot, id: 'other', chatSessionId: 'other-chat' });
      draft.jobs.push({ ...job, id: 'a', title: 'Alpha' }, { ...job, id: 'b', title: 'Beta' }, { ...job, id: 'c', botId: 'other', title: 'Gamma' });
    });
    const poll = () => store.update((draft) => { draft.jobs[0]!.pr = { url: 'https://github.com/a/b/pull/4', number: 4, state: 'open', merge: 'unknown', checks: 'failed' }; });
    await Promise.all([poll(), store.update((draft) => { draft.jobs[1]!.attention = { kind: 'start', text: 'private', at: 3 }; }), poll()]);
    const notify = (id: string) => store.update((draft) => {
      draft.events.push({ id, botId: bot.id, jobId: 'b', key: 'turn:t', title: 'Beta', text: 'private', turnStatus: 'failed', quiet: true, at: 3 });
      draft.jobs[1]!.seenTurns = { session: 't' };
      recordDecision(draft, 'b', 'session:approval', false);
    });
    await notify('first');
    await store.update((draft) => { draft.events = []; });
    await notify('retry');
    await store.update((draft) => { draft.jobs[0]!.pr!.checks = 'passed'; });
    await store.update((draft) => { draft.jobs[0]!.ended = { outcome: 'landed', summary: 'private', at: 4 }; draft.jobs[0]!.cleanup = { state: 'done', at: 4 }; });
    await store.update((draft) => { draft.jobs = []; draft.events = []; });
    const reload = new BotStore(dir);
    await reload.load();
    const rows = reload.current.recaps?.find((r) => r.sessionId === bot.chatSessionId)?.rows;
    expect(rows?.map((r) => r.jobId)).toEqual(['a', 'b', 'a', 'b', 'b', 'b', 'a', 'a']);
    expect(rows?.[2]).toMatchObject({ text: 'PR #4 open · Checks: failed', url: 'https://github.com/a/b/pull/4' });
    expect(rows?.slice(4, 7).map((row) => row.text)).toEqual(['Decision needed in job session', 'Turn failed', 'Checks: passed']);
    // Each row says where the job stood, so that nothing has to read it back out of the words.
    expect(rows?.map((r) => r.state)).toEqual(['queued', 'queued', 'queued', 'needs-you', 'needs-you', 'needs-you', 'queued', 'done']);
    expect(JSON.stringify(rows)).not.toContain('private');
    expect(rows?.at(-1)?.text).toContain('Cleanup complete');
    expect(reload.current.recaps?.find((r) => r.sessionId === 'other-chat')?.rows.map((r) => r.jobId)).toEqual(['c']);
  });
  it('records a job that was set going as working until a turn of it ends', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    const store = new BotStore(await home());
    await store.update((draft) => {
      draft.bots.push(bot);
      draft.jobs.push({ id: 'a', botId: bot.id, title: 'Alpha', brief: 'x', projectRoot: 'x', createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} });
    });
    await store.update((draft) => { draft.jobs[0]!.sessionIds = ['s']; });
    await store.update((draft) => { draft.jobs[0]!.pr = { url: 'https://github.com/a/b/pull/4', number: 4, state: 'open', merge: 'unknown', checks: 'none' }; });
    await store.update((draft) => { draft.events.push({ id: 'e', botId: bot.id, jobId: 'a', key: 'turn:t', title: 'Alpha', text: 'x', turnStatus: 'completed', at: 2 }); });
    await store.update((draft) => { draft.jobs[0]!.autoTurns = 1; });
    await store.update((draft) => { draft.jobs[0]!.stopped = true; });
    expect(store.current.recaps?.[0]?.rows.map((row) => row.state)).toEqual(['queued', 'working', 'working', 'review', 'working', 'review']);
    const again = new BotStore(path.dirname(store.file));
    await again.load();
    expect(again.current.recaps).toEqual(store.current.recaps);
  });

  it('shows a change only once it is on disk, and recovers after a failed write', async () => {
    const dir = await home();
    const store = new BotStore(dir);
    await addSchedule(store, 'r_1');
    const before = await fs.readFile(store.file, 'utf8');
    await injectDiskFull();
    await expect(addSchedule(store, 'r_2')).rejects.toThrow('injected disk full');
    expect(store.current.schedules).toEqual(['r_1']);
    expect(await fs.readFile(store.file, 'utf8')).toBe(before);
    await addSchedule(store, 'r_3');
    const again = new BotStore(dir);
    await again.load();
    expect(again.current.schedules).toEqual(['r_1', 'r_3']);
    expect(await fs.readdir(dir)).toEqual(['bots.json']);
  });

  it.each([['not json', '{oops'], ['a newer format', '{"version":9}'], ['a wrong shape', '{"version":2,"bots":[{}]}']])('refuses to replace a file holding %s', async (_name, text) => {
    const dir = await home();
    await fs.writeFile(path.join(dir, 'bots.json'), text);
    const store = new BotStore(dir);
    await store.load();
    expect(store.problem).toContain('have not been changed');
    await expect(addSchedule(store, 'r_1')).rejects.toThrow('have not been changed');
    expect(await fs.readFile(store.file, 'utf8')).toBe(text);
  });

  describe('and its last good copy', () => {
    const minute = 60_000;
    const files = async (dir: string) => (await fs.readdir(dir)).map((name) => name.replace(/\d{6,}/, 'N')).sort();
    const copyOf = async (dir: string) => JSON.parse(await fs.readFile(path.join(dir, 'bots.json.last-good.tmp'), 'utf8')) as { savedAt: number; schedules: string[] };
    /** A saved file and a copy of an hour ago, then whatever happened to the file. */
    async function damaged(text: string, copy?: string): Promise<{ dir: string; store: BotStore; log: ReturnType<typeof vi.fn> }> {
      const dir = await home();
      await fs.writeFile(path.join(dir, 'bots.json'), text);
      await fs.writeFile(path.join(dir, 'bots.json.last-good.tmp'), copy ?? JSON.stringify({ ...emptyState(), schedules: ['r_old'], savedAt: Date.now() - 60 * minute }));
      const log = vi.fn();
      return { dir, store: new BotStore(dir, log), log };
    }

    it('follows the file at most every few minutes, and once more when the app closes', async () => {
      const dir = await home();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const store = new BotStore(dir);
        for (let n = 0; n < 5; n++) await addSchedule(store, `r_${n}`);
        expect(await files(dir), 'no save waits for a second write').toEqual(['bots.json']);
        await vi.advanceTimersByTimeAsync(COPY_EVERY_MS);
        await vi.waitFor(async () => { expect((await copyOf(dir)).schedules).toHaveLength(5); });
        await addSchedule(store, 'r_last');
        expect((await copyOf(dir)).schedules).toHaveLength(5);
        await store.close();
        const copy = await copyOf(dir);
        expect(copy.schedules.at(-1)).toBe('r_last');
        expect(Math.abs(copy.savedAt - Date.now())).toBeLessThan(minute);
        if (process.platform !== 'win32') expect((await fs.stat(path.join(dir, 'bots.json.last-good.tmp'))).mode & 0o777).toBe(0o600);
      } finally { vi.useRealTimers(); }
    });

    it('never holds a state that could not be saved, and survives a write that fails', async () => {
      const dir = await home();
      const store = new BotStore(dir);
      await addSchedule(store, 'r_1');
      await injectDiskFull();
      await expect(addSchedule(store, 'r_2')).rejects.toThrow('injected disk full');
      await store.close();
      expect((await copyOf(dir)).schedules).toEqual(['r_1']);
    });

    it.each([['cut short', '{"version":2,"bots":[{"na'], ['empty', ''], ['only zeros', '\0'.repeat(64)]])('takes the place of a file that is %s, which is kept', async (_name, text) => {
      const { dir, store, log } = await damaged(text);
      await store.load();
      expect(store.problem).toBeUndefined();
      expect(store.current.schedules).toEqual(['r_old']);
      expect(store.current.notice).toMatch(/last good copy \(.+, 1h old\)\. Newer changes may be missing/);
      expect(await files(dir)).toEqual(['bots.json', 'bots.json.damaged-N.tmp', 'bots.json.last-good.tmp']);
      const aside = (await fs.readdir(dir)).find((name) => name.includes('damaged'))!;
      expect(await fs.readFile(path.join(dir, aside), 'utf8')).toBe(text);
      expect(log).toHaveBeenCalledWith('warn', expect.stringContaining(aside));
      await addSchedule(store, 'r_new');
      const again = new BotStore(dir);
      await again.load();
      expect(again.current.schedules).toEqual(['r_old', 'r_new']);
      expect(await files(dir), 'nothing is recovered twice').toHaveLength(3);
    });

    it.each([['a newer format', '{"version":9}'], ['a wrong shape', '{"version":2,"bots":[{}]}']])('leaves a file with %s alone', async (_name, text) => {
      const { dir, store } = await damaged(text);
      await store.load();
      await store.close();
      expect(store.problem).toContain('format this version cannot read');
      expect(await fs.readFile(store.file, 'utf8')).toBe(text);
      expect((await copyOf(dir)).schedules).toEqual(['r_old']);
      expect(await files(dir)).toHaveLength(2);
    });

    it.each(['EBUSY', 'EACCES', 'EPERM'])('leaves a file alone that cannot be opened (%s)', async (code) => {
      const { dir, store } = await damaged('{oops');
      const read = fs.readFile.bind(fs);
      vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
        if (file === store.file) throw Object.assign(new Error(code), { code });
        return read(file, options);
      });
      await store.load();
      expect(store.problem).toContain('could not be read');
      await expect(addSchedule(store, 'r_1')).rejects.toThrow('have not been changed');
      await store.close();
      vi.restoreAllMocks();
      expect(await fs.readFile(store.file, 'utf8')).toBe('{oops');
      expect(await files(dir)).toHaveLength(2);
    });

    it.each([['damaged too', '{no'], ['from a newer version', JSON.stringify({ version: 9, savedAt: 1 })], ['without its time', JSON.stringify(emptyState())]])('changes neither file when the copy is %s', async (_name, copy) => {
      const { dir, store } = await damaged('{oops', copy);
      await store.load();
      await expect(addSchedule(store, 'r_1')).rejects.toThrow('have not been changed');
      await store.close();
      expect(await fs.readFile(store.file, 'utf8')).toBe('{oops');
      expect(await fs.readFile(path.join(dir, 'bots.json.last-good.tmp'), 'utf8')).toBe(copy);
      expect(await files(dir)).toHaveLength(2);
    });

    it('changes nothing when the damaged file cannot be put aside or replaced', async () => {
      const { dir, store } = await damaged('{oops');
      await injectDiskFull();
      await store.load();
      expect(store.problem).toContain('have not been changed');
      expect(await fs.readFile(store.file, 'utf8')).toBe('{oops');
      expect(await files(dir)).toEqual(['bots.json', 'bots.json.last-good.tmp']);
    });

    it('takes a short read for what it is when the next one is whole', async () => {
      const { dir, store } = await damaged(JSON.stringify({ ...emptyState(), schedules: ['r_now'] }));
      const read = fs.readFile.bind(fs);
      let first = true;
      vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
        const whole = await read(file, options);
        if (!first || file !== store.file) return whole;
        first = false;
        return whole.slice(0, 9);
      });
      await store.load();
      expect(store.current.schedules).toEqual(['r_now']);
      expect(await files(dir)).toHaveLength(2);
    });
  });

  it('takes a job that an earlier version saved as stopped for stopped', async () => {
    const dir = await home();
    const job = { botId: 'ada', title: 'Fix it', brief: 'Fix it', projectRoot: dir, createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} };
    await fs.writeFile(path.join(dir, 'bots.json'), JSON.stringify({ ...emptyState(), jobs: [{ ...job, id: 'job_a', halted: true }, { ...job, id: 'job_b' }] }));
    const store = new BotStore(dir);
    await store.load();
    expect(store.current.jobs.map(({ stopped }) => stopped)).toEqual([true, undefined]);
  });

  it('carries over who a v0.4 preview bot was and what it was told, and nothing that granted anything', async () => {
    const dir = await home();
    const revision = (name: string, extra = {}) => ({ name, instructions: 'Check changes.', skills: [], harness: 'pi', model: 'x', hostOverrideId: null, version: 1, createdAt: 5, archived: false, ...extra });
    await fs.writeFile(path.join(dir, 'bots.json'), JSON.stringify({
      schemaVersion: 1, previewEnabled: true, owner: {}, host: {}, conversations: [], jobs: [{ grants: [{ access: 'write' }] }], receipts: [], audit: [],
      profiles: [
        { id: 'a', ownerId: 'o', revisions: [revision('Old name'), revision('Review Bot')], preferences: { version: 1, text: 'Be brief.\n\nCite lines.', updatedAt: 7 } },
        { id: 'b', ownerId: 'o', revisions: [revision('Gone', { archived: true, harness: 'cursor' })], preferences: { version: 0, text: null, updatedAt: 0 } }
      ]
    }));
    const store = new BotStore(dir);
    await store.load();
    expect(store.problem).toBeUndefined();
    expect(store.current.jobs).toEqual([]);
    expect(store.current.bots).toMatchObject([
      { name: 'Review Bot', role: 'Check changes.', harness: 'pi', merge: 'ask', memory: [{ text: 'Be brief.', by: 'you' }, { text: 'Cite lines.' }] },
      { name: 'Gone', harness: 'claude', archived: true, memory: [] }
    ]);
    await addSchedule(store, 'r_1');
    expect(JSON.parse(await fs.readFile(store.file, 'utf8'))).toMatchObject({ version: 2, bots: [{ name: 'Review Bot' }, { name: 'Gone' }] });
  });
});

describe('what the owner can change', () => {
  it('checks a profile at the door', async () => {
    const world = await makeWorld();
    const good = world.profile();
    expect(profileSchema.safeParse(good).success).toBe(true);
    for (const maxWorkingJobs of [1, 20]) expect(profileSchema.parse({ ...good, maxWorkingJobs }).maxWorkingJobs).toBe(maxWorkingJobs);
    const bad: Partial<Record<keyof BotProfile, unknown>>[] = [
      ...[0, 21, 1.5, '2', null, true, NaN, Infinity].map((maxWorkingJobs) => ({ maxWorkingJobs })),
      { name: ' ' }, { name: 'two\nlines' }, { harness: 'cursor' }, { projects: [] }, { hours: { from: 9, to: 9 } }, { merge: 'always' }, { proactivity: 'max' }, { permissionMode: 'root' }
    ];
    for (const patch of bad) expect(profileSchema.safeParse({ ...good, ...patch }).success, JSON.stringify(patch)).toBe(false);
    expect(profileSchema.safeParse({ ...good, chatSessionId: 's_other' }).success).toBe(false);
  });

  it('reloads legacy and customized job limits together', async () => {
    const world = await makeWorld();
    const legacy = await world.service.create(world.profile());
    const custom = await world.service.create({ ...world.profile(), name: 'Custom', maxWorkingJobs: 20 });
    const dir = await home();
    const store = new BotStore(dir);
    await fs.writeFile(store.file, JSON.stringify({ ...emptyState(), bots: [legacy, custom] }));
    await store.load();
    expect(store.current.bots.map((bot) => bot.maxWorkingJobs ?? 3)).toEqual([3, 20]);
  });

  it('applies a new name, harness and model to the conversation, and an unset model really clears', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile({ maxWorkingJobs: 1, model: { provider: 'anthropic', model: 'one' } }));
    await world.service.update(bot.id, world.profile({ name: 'Renamed', harness: 'pi' }));
    const [saved] = world.service.snapshot().bots;
    expect(saved).toMatchObject({ id: bot.id, name: 'Renamed', harness: 'pi' });
    expect(saved).not.toHaveProperty('model');
    expect(saved).not.toHaveProperty('maxWorkingJobs');
    expect(world.manager.get(bot.chatSessionId!)).toMatchObject({ title: 'Renamed', config: { harness: 'pi' } });
  });

  it('renames a bot and changes its effort without interrupting what it is saying, but moves it to another model only when idle', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    let release: () => void = () => undefined;
    world.chat = async ({ say }) => { await new Promise<void>((resolve) => { release = resolve; }); say('Finished.'); };
    await world.manager.send(bot.chatSessionId!, { text: 'Take your time' });
    await vi.waitFor(() => expect(world.chatTurns).toHaveLength(1), { timeout: 5000 });
    await world.service.update(bot.id, world.profile({ name: 'Renamed', effort: 'high' }));
    await expect(world.service.update(bot.id, world.profile({ name: 'Renamed', effort: 'high', model: { provider: 'anthropic', model: 'two' } }))).rejects.toThrow('once it is idle');
    release();
    await vi.waitFor(() => expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'), { timeout: 5000 });
    const items = await world.items(bot.chatSessionId!);
    expect(items.findLast((item) => item.kind === 'turn')).toMatchObject({ status: 'completed' });
    expect(world.manager.get(bot.chatSessionId!)).toMatchObject({ title: 'Renamed', activeEffort: 'high' });
  });

  it('starts fresh with the same memory, and a removed bot takes its conversation with it', async () => {
    const world = await makeWorld();
    const { botId, chat, job } = await withJob(world);
    await world.service.setMemory(botId, 'Be brief.');
    await vi.waitFor(() => expect(world.manager.get(chat)?.status).toBe('idle'), { timeout: 5000 });
    const next = await world.service.startFresh(botId);
    expect(next).not.toBe(chat);
    expect(world.manager.get(chat)?.archived).toBe(true);
    expect(world.service.snapshot().bots[0]!.memory).toHaveLength(1);

    await expect(world.service.remove(botId)).rejects.toThrow('open jobs');
    await expect(world.service.setArchived(botId, true)).rejects.toThrow('open jobs');
    await world.service.jobAction(job.id, 'drop');
    await world.service.remove(botId);
    expect(world.service.snapshot()).toMatchObject({ bots: [], jobs: [] });
    expect([world.manager.get(chat), world.manager.get(next)]).toEqual([undefined, undefined]);
    expect(await there(path.join(world.dir, 'data', 'bots', botId))).toBe(false);
    expect(world.manager.get(job.sessionIds[0]!)?.archived).toBe(true);
  });

  it('edits, removes and bounds memories', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    await world.service.setMemory(bot.id, 'First.');
    const [first] = world.service.snapshot().bots[0]!.memory;
    await world.service.setMemory(bot.id, 'Changed.', first!.id);
    expect(world.service.snapshot().bots[0]!.memory).toMatchObject([{ id: first!.id, text: 'Changed.' }]);
    await world.service.setMemory(bot.id, '  ', first!.id);
    expect(world.service.snapshot().bots[0]!.memory).toEqual([]);
    await expect(world.service.setMemory(bot.id, 'x', first!.id)).rejects.toThrow('already gone');
  });

  it('tells the next turn what the owner changed, even mid-answer, and does not start over for what the bot saved itself', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile());
    const talk = async (text: string) => {
      const before = world.chatTurns.length;
      await world.manager.send(bot.chatSessionId!, { text });
      await vi.waitFor(() => { expect(world.chatTurns).toHaveLength(before + 1); expect(world.manager.get(bot.chatSessionId!)?.status).toBe('idle'); }, { timeout: 5000 });
      return world.chatStarts.length;
    };
    world.chat = async ({ text, call }) => {
      if (text.includes('Save')) await call('remember', { text: 'The bot’s own note.' });
      if (text.includes('Slow')) await world.service.setMemory(bot.id, 'Changed meanwhile.');
    };
    expect(await talk('Hello')).toBe(1);
    expect(await talk('Nothing changed')).toBe(1);
    await world.service.setMemory(bot.id, 'Be brief.');
    expect(await talk('After a memory')).toBe(2);
    expect(world.chatStarts.at(-1)).toContain('Be brief.');
    expect(await talk('Save that')).toBe(2);
    expect(await talk('Still the same')).toBe(2);
    expect(await talk('Slow one')).toBe(2);
    expect(await talk('After an edit it was busy for')).toBe(3);
    expect(world.chatStarts.at(-1)).toContain('Changed meanwhile.');
    expect(world.chatStarts.at(-1)).toContain('The bot’s own note.');
    await world.service.update(bot.id, world.profile({ role: 'Only answers questions.' }));
    expect(await talk('After a new role')).toBe(4);
    expect(world.chatStarts.at(-1)).toContain('Only answers questions.');
    const other = path.join(world.dir, 'another');
    world.settings.folders.push(other);
    expect(await talk('After a new project')).toBe(5);
    expect(world.chatStarts.at(-1)).toContain(other);
  });

  it('leaves out what a live session in the owner’s other copy of the app uses, and calls nothing unused when that copy cannot be read', async () => {
    const world = await makeWorld();
    const add = (name: string) => { const dir = path.join(world.dir, name); git(world.repo, 'worktree', 'add', '-qb', `job/${name}`, dir); return dir; };
    const [live, filed, free] = [add('live'), add('filed'), add('free')];
    git(world.repo, 'branch', 'held');
    const other = path.join(world.dir, 'other-profile');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'sessions.json'), JSON.stringify([{ id: 'a', cwd: live }, { id: 'b', cwd: filed, archived: true }, { id: 'c', cwd: world.repo, worktreeBranch: 'held' }]));
    const scan = await world.service.scanLeftovers(world.repo);
    expect(scan.items).toHaveLength(2);
    expect(new Set(scan.items.map((item) => item.path ?? item.branch))).toEqual(new Set([filed, free]));
    expect(scan.inUse).toBe(1);

    await fs.writeFile(path.join(other, 'sessions.json'), '{ half');
    await expect(world.service.scanLeftovers(world.repo)).rejects.toThrow('other copy of Vocs Code');
    const results = await world.service.removeLeftovers(scan.id, scan.items.map((item) => item.id));
    expect(results.every((result) => !result.ok)).toBe(true);
    expect([await there(filed), await there(free)]).toEqual([true, true]);
  });

  it('scans only folders that are projects', async () => {
    const world = await makeWorld();
    expect(() => world.service.scanLeftovers(world.dir)).toThrow('not one of your projects');
  });
});
