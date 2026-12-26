/** Saved bots: failed writes, unreadable files, the v0.4 preview format, and the owner's actions on them. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotStore, profileSchema } from '../src/main/bots/store';
import type { BotProfile } from '../src/shared/bots';
import { closeWorlds, makeWorld, there, withJob } from './support/bots';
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
    const bad: Partial<Record<keyof BotProfile, unknown>>[] = [
      { name: ' ' }, { name: 'two\nlines' }, { harness: 'cursor' }, { projects: [] }, { hours: { from: 9, to: 9 } }, { merge: 'always' }, { proactivity: 'max' }, { permissionMode: 'root' }
    ];
    for (const patch of bad) expect(profileSchema.safeParse({ ...good, ...patch }).success, JSON.stringify(patch)).toBe(false);
    expect(profileSchema.safeParse({ ...good, chatSessionId: 's_other' }).success).toBe(false);
  });

  it('applies a new name, harness and model to the conversation, and an unset model really clears', async () => {
    const world = await makeWorld();
    const bot = await world.service.create(world.profile({ model: { provider: 'anthropic', model: 'one' } }));
    await world.service.update(bot.id, world.profile({ name: 'Renamed', harness: 'pi' }));
    const [saved] = world.service.snapshot().bots;
    expect(saved).toMatchObject({ id: bot.id, name: 'Renamed', harness: 'pi' });
    expect(saved).not.toHaveProperty('model');
    expect(world.manager.get(bot.chatSessionId!)).toMatchObject({ title: 'Renamed', config: { harness: 'pi' } });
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

  it('scans only folders that are projects', async () => {
    const world = await makeWorld();
    expect(() => world.service.scanLeftovers(world.dir)).toThrow('not one of your projects');
  });
});
