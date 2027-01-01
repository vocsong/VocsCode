/** A review of a bot's job from the click to the result: the real services, Git and files, with the model scripted. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withRepoGitMutex } from '../src/main/git/exec';
import { WorktreeLifecycleManager } from '../src/main/worktree-lifecycle';
import { closeWorlds, eventually, git, makeWorld, there, type Turn } from './support/bots';
import { aWhile, built, CHANGES, companion, file, holdSave, never, OPUS, quiet, report, reviewOf, says, script, start, statuses, TITLE } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => { vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings')); });
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

describe('round one', () => {
  it('R02: reviews the commit in a fresh session with the job’s own settings, inside a copy', async () => {
    const world = await makeWorld();
    const { job, head, chat } = await built(world, TITLE, { model: { provider: 'anthropic', model: OPUS }, effort: 'high' });
    let copied: string[] = [];
    let servers: unknown;
    const seen = script(world, { reviews: [async (turn) => { copied = await fs.readdir(path.join(turn.meta.cwd, 'source')); servers = await turn.ctx.mcpServers(); turn.say(report(), OPUS); }] });
    expect(await quiet(world)).toMatchObject({ head, target: 'main', harness: 'claude', model: { model: OPUS }, effort: 'high', round: 1, used: 0, sessions: { planned: 5, most: 9 } });
    expect(world.manager.list().some((meta) => meta.bot?.role === 'review')).toBe(false);
    expect(await there(companion(world))).toBe(false);
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    const [turn] = seen.reviews;
    expect(seen.reviews).toHaveLength(1);
    expect(turn!.meta.config).toMatchObject({ harness: 'claude', model: { provider: 'anthropic', model: OPUS }, effort: 'high', permissionMode: 'plan' });
    expect(turn!.meta.cwd).toContain('review-copies');
    expect(copied).toEqual(expect.arrayContaining(['add.js', 'app.txt']));
    expect(turn!.ctx.review?.gate.tools).toEqual(['Read', 'Glob', 'Grep']);
    expect(servers).toEqual([]);
    expect(turn!.text).toBe('Review the commit in this folder. Start with input/brief.md and input/diff.patch.');
    expect(reviewOf(world)).toMatchObject({ used: 1, most: 9, repair: false, rounds: [{ round: 1, why: 'first', head, independence: 'same', settings: { reported: { model: OPUS }, source: { model: 'bot', effort: 'bot' } } }] });
    // Nothing of it stays behind, and the job is as it was.
    await eventually(() => expect(world.manager.get(turn!.meta.id)?.archived).toBe(true));
    await vi.waitFor(async () => { expect(await there(turn!.meta.cwd)).toBe(false); }, { timeout: 5000 });
    expect(world.jobOf(TITLE)).toMatchObject({ sessionIds: job.sessionIds, builderSessionId: job.builderSessionId, autoTurns: 1 });
    expect(await quiet(world)).toMatchObject({ held: 'This commit has been reviewed already.' });
    await world.manager.send(chat, { text: 'How is it going?' });
    await eventually(() => expect(world.chatTurns.at(-1)).toContain('Result: Nothing found'));
  });

  it('E17: leaves no trace while nobody asks for one', async () => {
    let world = await makeWorld();
    await built(world);
    await aWhile();
    expect(world.service.snapshot()).not.toHaveProperty('reviews');
    world = await world.restart();
    expect(await there(companion(world))).toBe(false);
    expect(await there(path.join(world.dir, 'data', 'review-copies'))).toBe(false);
  });

  it('R07: sends nothing to the builder and merges nothing without leave to repair', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['changes']));
    await aWhile();
    expect(seen).toMatchObject({ packets: [], reviews: { length: 1 } });
    expect(reviewOf(world)?.rounds[0]?.findings).toMatchObject([{ ref: 'F1', actionable: true }]);
    expect(reviewOf(world)?.repairing).toBeUndefined();
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(world.jobOf(TITLE)).toMatchObject({ autoTurns: 1 });
    expect(world.jobOf(TITLE).outbox).toBeUndefined();
  });

  it('E01: takes the same click twice as one, and starts it again once after a restart', async () => {
    let world = await makeWorld();
    const { job, head } = await built(world);
    const seen = script(world, { reviews: [never] });
    const { agreement } = await quiet(world);
    await Promise.all([1, 2].map(() => world.service.reviewAction(job.id, { action: 'start', head, agreement, repair: true })));
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
    const session = seen.reviews[0]!.meta;
    const again: Turn[] = [];
    world = await world.restart({ job: (turn) => { again.push(turn); turn.say(report(), OPUS); } });
    expect(world.manager.get(session.id)?.archived).toBe(true);
    expect(await there(session.cwd)).toBe(false);
    // The same round, one more of its sessions.
    await eventually(() => expect(statuses(world)).toEqual(['interrupted', 'passed']));
    await aWhile();
    expect(again).toHaveLength(1);
    expect(reviewOf(world)).toMatchObject({ used: 2, rounds: [{ round: 1 }, { round: 1, why: 'replacement' }] });
  });

  it('E01: a restart between saving and starting starts it, once', async () => {
    let world = await makeWorld();
    const { job } = await built(world);
    script(world, {});
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    await world.close();
    const saved = await file(world);
    Object.assign(saved.attempts![0]!, { status: 'queued', sessionId: undefined });
    Object.assign(saved.operations![0]!, { state: 'intent' });
    await fs.writeFile(companion(world), JSON.stringify(saved));
    const seen: Turn[] = [];
    world = await makeWorld({ dir: world.dir, job: (turn) => { seen.push(turn); turn.say(report(), OPUS); } });
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    await aWhile();
    expect(seen).toHaveLength(1);
    expect(reviewOf(world)).toMatchObject({ jobId: job.id, used: 1 });
  });

  it('E02: holds back while files are uncommitted, and refuses a commit nobody was shown', async () => {
    const world = await makeWorld();
    const { job, head } = await built(world);
    await fs.writeFile(path.join(job.worktree!.path, 'notes.txt'), 'later');
    expect((await quiet(world)).held).toBe('Commit these first, or they would be left out: notes.txt.');
    await fs.rm(path.join(job.worktree!.path, 'notes.txt'));
    await world.commit(job.worktree!.path, 'more.txt', 'more');
    await expect(world.service.reviewAction(job.id, { action: 'start', head, agreement: '', repair: false })).rejects.toThrow('another commit by now');
    expect(world.manager.list().some((meta) => meta.bot?.role === 'review')).toBe(false);
  });

  it('E02: an edit after handover changes nothing of what is reviewed', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    let read = '';
    script(world, { reviews: [async (turn) => {
      await fs.writeFile(path.join(job.worktree!.path, 'add.js'), 'broken');
      read = await fs.readFile(path.join(turn.meta.cwd, 'source/add.js'), 'utf8');
      turn.say(report(), OPUS);
    }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(read).toContain('a - b');
  });

  it('E03: a result for an older commit is history, whatever it says', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [async (turn) => { await world.commit(job.worktree!.path, 'more.txt', 'more'); turn.say(CHANGES, OPUS); }] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['stale']));
    await aWhile();
    expect(reviewOf(world)).toMatchObject({ outdated: true, rounds: [{ findings: [] }] });
    expect(seen.packets).toEqual([]);
  });

  it('R04: a running reviewer keeps its settings, and a waiting one gets those of the moment it starts', async () => {
    const world = await makeWorld();
    const first = await built(world, TITLE, { effort: 'low' });
    world.chat = async ({ text, call }) => { if (text.endsWith('One more')) await call('start_job', { project: 'repo', title: 'Other', brief: 'Brief for Other' }); };
    const react = world.job;
    world.job = async (turn) => { if (turn.text.includes('Brief for Other')) await world.commit(turn.meta.cwd, 'add.js', 'export const add = 1;\n'); else await react(turn); };
    await world.manager.send(first.chat, { text: 'One more' });
    await eventually(() => expect(world.jobOf('Other').sessionIds).toHaveLength(1));
    let finish = () => undefined as void;
    const seen = script(world, { reviews: [async (turn) => { await new Promise<void>((resolve) => { finish = resolve; }); turn.say(report(), OPUS); }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    expect(await start(world, false, 'Other')).toBe('It starts once the other review is done');
    const { id: _id, createdAt: _created, updatedAt: _updated, chatSessionId: _chat, memory: _memory, ...profile } = world.state().bots[0]!;
    await world.service.update(first.botId, { ...profile, effort: 'high' });
    await aWhile(100);
    expect(seen.reviews).toHaveLength(1);
    expect(world.manager.get(seen.reviews[0]!.meta.id)?.config.effort).toBe('low');
    finish();
    await eventually(() => expect(statuses(world, 'Other')).toEqual(['passed']));
    expect(seen.reviews[1]!.meta.config.effort).toBe('high');
    expect(reviewOf(world)?.rounds[0]?.settings?.asked.effort).toBe('low');
  });

  it.each(['review', 'job', 'session'] as const)('E11: stopping the %s ends it, and nothing follows', async (what) => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [never] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    if (what === 'review') await world.service.reviewAction(job.id, { action: 'stop' });
    else if (what === 'job') await world.service.jobAction(job.id, 'stop');
    else await world.manager.interrupt(seen.reviews[0]!.meta.id);
    await eventually(() => expect(statuses(world)).toEqual(['stopped']));
    // What the reviewer runs is never taken for the job's, nor the other way round.
    expect(world.endStarted.mock.calls.map(([ids]) => ids)).toEqual(what === 'job' ? [job.sessionIds] : []);
    expect(job.sessionIds).not.toContain(seen.reviews[0]!.meta.id);
    await aWhile();
    expect(seen).toMatchObject({ packets: [], reviews: { length: 1 } });
    await vi.waitFor(async () => { expect(await there(seen.reviews[0]!.meta.cwd)).toBe(false); }, { timeout: 5000 });
  });

  it('N16: holds a review on a harness it can’t bound, and never takes another', async () => {
    const world = await makeWorld();
    const { job, head } = await built(world, TITLE, { jobHarness: 'antigravity' });
    const quote = await quiet(world);
    expect(quote).toMatchObject({ harness: 'antigravity' });
    expect(quote.held).toBe('Waiting for a supported review session. This job runs on Antigravity, which can use some tools without asking the app first, so a reviewer could leave its copy. Not reviewed.');
    await expect(world.service.reviewAction(job.id, { action: 'start', head, agreement: '', repair: false })).rejects.toThrow('Waiting for a supported review session');
    expect(world.manager.list().some((meta) => meta.bot?.role === 'review')).toBe(false);
    // The job itself goes on as ever.
    await world.service.jobAction(job.id, 'drop');
    expect(world.jobOf(TITLE).ended?.outcome).toBe('dropped');
  });

  it('E07: asks once for a report it can read, then calls it inconclusive', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [says('Looks good to me!'), says('Really, it is fine.')] });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['inconclusive']));
    expect(seen.reviews.map(({ meta }) => meta.id)).toEqual([seen.reviews[0]!.meta.id, seen.reviews[0]!.meta.id]);
    expect(seen.reviews[1]!.text).toContain('could not be read');
    expect(seen.packets).toEqual([]);
    expect(reviewOf(world)?.used).toBe(1);
  });

  it('counts a result for nothing once its copy was changed', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, { reviews: [async (turn) => { const at = path.join(turn.meta.cwd, 'source/add.js'); await fs.chmod(at, 0o666); await fs.writeFile(at, 'x'); turn.say(report(), OPUS); }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['interrupted']));
  });

  it('waits for a usage limit in its session, and starts no other', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [() => { throw new Error('success: You\'ve hit your limit'); }] });
    await start(world);
    await eventually(() => expect(reviewOf(world)?.rounds).toMatchObject([{ status: 'queued', limit: {} }]));
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
    expect(world.manager.get(seen.reviews[0]!.meta.id)?.archived).toBeFalsy();
  });

  it('lets nobody write to a reviewer, widen it or open it again', async () => {
    const world = await makeWorld();
    await built(world);
    const seen = script(world, { reviews: [never] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    const { id } = seen.reviews[0]!.meta;
    await expect(world.manager.send(id, { text: 'Now fix it' })).rejects.toThrow();
    await expect((async () => world.manager.setPermissionMode(id, 'full-auto'))()).rejects.toThrow();
    expect(world.manager.get(id)?.config.permissionMode).toBe('plan');
    await world.service.reviewAction(world.jobOf(TITLE).id, { action: 'stop' });
    await eventually(() => expect(world.manager.get(id)?.archived).toBe(true));
    await expect(world.manager.send(id, { text: 'Go on' })).rejects.toThrow();
    expect(seen.reviews).toHaveLength(1);
  });

  it('only reads its own copy: it takes no folder from its builder, and nothing it waits for takes the project’s Git', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [never] });
    // Somebody writes in the repository for a long time: files Git was told to overlook need their own look.
    git(job.worktree!.path, 'update-index', '--assume-unchanged', 'app.txt');
    let free = () => undefined as void;
    const writing = withRepoGitMutex(world.repo, 'test', () => new Promise<void>((resolve) => { free = resolve; }));
    try {
      await start(world);
      await eventually(() => expect(statuses(world)).toEqual(['running']));
      const { id, cwd } = seen.reviews[0]!.meta;
      expect(world.manager.leases.snapshot().filter(({ sessionId }) => sessionId === id)).toMatchObject([{ mode: 'read', cwd }]);
      expect(cwd).toContain('review-copies');
      // By its role, not only by the settings it was started with.
      expect(world.manager['leaseMode']({ ...seen.reviews[0]!.meta, config: { ...seen.reviews[0]!.meta.config, permissionMode: 'full-auto' } })).toBe('read');
      expect(world.manager.leases.acquireSync({ sessionId: 'mine', title: 'Mine', cwd: job.worktree!.path, mode: 'write' })).toMatchObject({ ok: true });
      // Asking for it openly gets nobody past it either.
      await expect(world.manager.send(id, { text: 'Fix it', overrideWriterLease: true })).rejects.toThrow('This is a review');
      expect(world.manager.leases.snapshot().filter(({ sessionId }) => sessionId === id)).toMatchObject([{ mode: 'read' }]);
    } finally { free(); await writing; }
  });

  it('keeps its copy and the job’s worktree when worktrees nobody uses are cleaned up', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [never] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['running']));
    const { cwd } = seen.reviews[0]!.meta;
    // Merged and clean, so only being in use keeps it.
    git(world.repo, 'merge', '-q', '--no-edit', job.worktree!.branch);
    const janitor = new WorktreeLifecycleManager({
      sessionsRoot: path.join(world.dir, 'data', 'sessions'), projectRoots: () => [world.repo], listSessions: () => world.manager.list(), activeSessionIds: () => world.manager.activeSessionIds(),
      botInUse: () => world.service.inUse(), leasedFolders: () => world.manager.leases.leasedFolders(), graceMs: 0
    });
    const { pruned, kept } = await janitor.runSweep();
    await janitor.close();
    expect(pruned).toEqual([]);
    expect(kept.find(({ branch }) => branch === job.worktree!.branch)).toMatchObject({ reason: 'in_use' });
    expect(await there(path.join(cwd, 'source', 'add.js'))).toBe(true);
    expect(await there(job.worktree!.path)).toBe(true);
    expect(statuses(world)).toEqual(['running']);
  });

  it('E17: leaves a folder alone that somebody else made under the same name', async () => {
    let world = await makeWorld();
    await built(world);
    await world.close();
    const mine = path.join(world.dir, 'data', 'review-copies', 'mine');
    await fs.mkdir(mine, { recursive: true });
    world = await makeWorld({ dir: world.dir });
    expect(await there(mine)).toBe(true);
  });

  it('E11: a stop while the first review is being saved counts', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, {});
    const save = holdSave(world, (state) => state.includes('"queued"'));
    const asked = start(world);
    await save.reached;
    const stopped = world.service.jobAction(job.id, 'stop');
    save.release();
    await expect(asked).rejects.toThrow('It was stopped before it began.');
    await stopped;
    await aWhile();
    expect(seen.reviews).toEqual([]);
    expect(reviewOf(world)).toBeUndefined();
  });

  it('E11: is not offered while Stop still ends the job’s commands, and is after that', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, {});
    const shown = await quiet(world);
    const reached = Promise.withResolvers<void>();
    const over = Promise.withResolvers<void>();
    world.endStarted.mockImplementationOnce(async (ids, stop) => { for (const id of ids) await stop(id); reached.resolve(); await over.promise; return true; });
    const stopped = world.service.jobAction(job.id, 'stop');
    await reached.promise;
    await aWhile();
    expect((await world.service.reviewQuote(job.id)).held).toContain('The job is still working');
    await expect(world.service.reviewAction(job.id, { action: 'start', head: shown.head!, agreement: shown.agreement, repair: false })).rejects.toThrow('The job is still working');
    over.resolve();
    await stopped;
    await aWhile();
    expect(seen.reviews).toEqual([]);
    expect((await world.service.reviewQuote(job.id)).held).toBeUndefined();
  });

  it('E11: a stop while that is being written to disk counts too', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, {});
    const { store } = world.service['reviews'];
    const update = store.update.bind(store);
    let stopped: Promise<string> | undefined;
    store.update = (change) => update((draft) => {
      const result = change(draft);
      if (draft.attempts.some(({ status }) => status === 'queued')) stopped ??= world.service.reviewAction(job.id, { action: 'stop' });
      return result;
    });
    await start(world);
    await stopped;
    await aWhile();
    expect(statuses(world)).toEqual(['stopped']);
    expect(seen.reviews).toEqual([]);
  });

  it('E11: a stop while the prompt is on its way keeps it from being sent', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, {});
    const deliver = world.manager.deliverBot.bind(world.manager);
    let send = () => undefined as void;
    const held = new Promise<void>((resolve) => { send = resolve; });
    const spy = vi.spyOn(world.manager, 'deliverBot').mockImplementation(async (...args) => { await held; return deliver(...args); });
    await start(world);
    await eventually(() => expect(spy).toHaveBeenCalled());
    await world.service.reviewAction(job.id, { action: 'stop' });
    expect(spy.mock.calls[0]![4]?.signal.aborted).toBe(true);
    send();
    await eventually(() => expect(statuses(world)).toEqual(['stopped']));
    await aWhile();
    expect(seen.reviews).toEqual([]);
  });

  it('E01: the request of a review that is over starts no other', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says('No.'), says('No.')] });
    const quote = await quiet(world);
    const request = { action: 'start', head: quote.head!, agreement: quote.agreement, repair: false } as const;
    await world.service.reviewAction(job.id, request);
    await eventually(() => expect(statuses(world)).toEqual(['inconclusive']));
    await quiet(world);
    await expect(world.service.reviewAction(job.id, request)).rejects.toThrow('has changed since you saw it');
    expect(seen.reviews).toHaveLength(2); // One session, asked twice for its report.
    expect(reviewOf(world)?.used).toBe(1);
  });

  it('R04: sends the code to nobody the user was not shown', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, {});
    const quote = await quiet(world);
    expect(quote.sendsTo).toBe('Anthropic');
    const elsewhere = () => { world.settings.providers = [{ id: 'anthropic', kind: 'anthropic', name: 'Gateway', baseUrl: 'https://gateway.example.invalid', enabled: true, hasApiKey: false, models: [] }]; };
    elsewhere();
    await expect(world.service.reviewAction(job.id, { action: 'start', head: quote.head!, agreement: quote.agreement, repair: false })).rejects.toThrow('has changed since you saw it');
    world.settings.providers = [];
    // The same while it waits for its turn.
    const save = holdSave(world, (state) => state.includes('"queued"'));
    const asked = start(world);
    await save.reached;
    elsewhere();
    save.release();
    await asked;
    await eventually(() => expect(statuses(world)).toEqual(['interrupted']));
    expect(reviewOf(world)?.rounds[0]?.detail).toContain('would now go to Gateway (gateway.example.invalid), not to Anthropic');
    expect(seen.reviews).toEqual([]);
  });

  it('R04: an address that changes while the start is checked is never taken for the one shown', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, {});
    const quote = await quiet(world);
    const reviews = world.service['reviews'];
    const headOf = reviews['headOf'].bind(reviews);
    reviews['headOf'] = async (of) => {
      const head = await headOf(of);
      world.settings.providers = [{ id: 'anthropic', kind: 'anthropic', name: 'Gateway', baseUrl: 'https://gateway.example.invalid', enabled: true, hasApiKey: false, models: [] }];
      return head;
    };
    await world.service.reviewAction(job.id, { action: 'start', head: quote.head!, agreement: quote.agreement, repair: false });
    await eventually(() => expect(statuses(world)).toEqual(['interrupted']));
    expect(reviewOf(world)?.rounds[0]?.detail).toContain('would now go to Gateway');
    expect(seen.reviews).toEqual([]);
  });

  it('E11: a stop while the result is being kept stands', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    const seen = script(world, { reviews: [says(CHANGES)] });
    const { store } = world.service['reviews'];
    const keep = store.keep.bind(store);
    let reach = () => undefined as void;
    let go = () => undefined as void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    const held = new Promise<void>((resolve) => { go = resolve; });
    store.keep = async (text) => { reach(); await held; return keep(text); };
    await start(world, true);
    await reached;
    expect(await world.service.reviewAction(job.id, { action: 'stop' })).toBe('Review stopped');
    go();
    await eventually(() => expect(statuses(world)).toEqual(['stopped']));
    await aWhile();
    expect(reviewOf(world)?.rounds[0]?.findings).toEqual([]);
    expect(seen.packets).toEqual([]);
  });

  it('R02: without a model of the bot’s own, runs on the one its builder got', async () => {
    const world = await makeWorld();
    const home = path.join(world.dir, 'claude');
    await fs.mkdir(home);
    await fs.writeFile(path.join(home, 'settings.json'), JSON.stringify({ model: 'from-the-file' }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', home);
    world.settings.defaultModelByHarness = { claude: { provider: 'anthropic', model: OPUS } };
    const { job } = await built(world, TITLE, { effort: 'minimal' });
    const seen = script(world, {});
    expect(await quiet(world)).not.toHaveProperty('effort');
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(seen.reviews[0]!.meta.config.model).toEqual(world.manager.get(job.builderSessionId!)?.config.model);
    expect(reviewOf(world)?.rounds[0]?.settings).toMatchObject({ asked: { model: { model: OPUS } }, source: { model: 'app' } });
  });

  it('is interrupted when what came of it can’t be saved, and can be started again', async () => {
    const world = await makeWorld();
    await built(world);
    script(world, {});
    const { store } = world.service['reviews'];
    const update = store.update.bind(store);
    let failed = false;
    store.update = async (change) => {
      const draft = structuredClone(store.current);
      change(draft as never);
      if (!failed && draft.attempts.some(({ status }) => status === 'passed')) { failed = true; throw new Error('disk full'); }
      return update(change);
    };
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['interrupted']));
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['interrupted', 'passed']));
  });

  it('says so when the report it rests on is gone', async () => {
    let world = await makeWorld();
    await built(world);
    script(world, {});
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    await world.close();
    await fs.rm(path.join(world.dir, 'data', 'review-artifacts'), { recursive: true });
    world = await makeWorld({ dir: world.dir });
    expect(reviewOf(world)?.rounds[0]).toMatchObject({ status: 'passed', unverifiable: true });
  });

  it('names a newer commit once the job made one', async () => {
    const world = await makeWorld();
    const { job } = await built(world);
    script(world, {});
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(reviewOf(world)?.outdated).toBeUndefined();
    const react = world.job;
    world.job = async (turn) => { if (turn.text.includes('One more')) { await world.commit(turn.meta.cwd, 'more.txt', 'more'); turn.say('Done'); } else await react(turn); };
    await world.manager.send(job.builderSessionId!, { text: 'One more' });
    await eventually(() => expect(reviewOf(world)?.outdated).toBe(true));
  });
});
