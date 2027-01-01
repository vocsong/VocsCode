/** Reviews that start by themselves: who may switch them on, what a builder can hand over, and what stops them (R06, R07, R09, N14, E01). */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startsReviewer } from '../src/main/review/own-review';
import { REVIEW_LIMITS } from '../src/shared/review';
import type { AutoChange, AutoMode } from '../src/shared/review-auto';
import { closeWorlds, eventually, git, makeWorld, withJob, type Turn, type World } from './support/bots';
import { changeWithOldApp } from './support/bots-store-4da92f6d';
import { aWhile, built, CHANGES, companion, file, holdSave, isReview, never, OPUS, quiet, repairs, report, reviewOf, says, script, spec, start, statuses, TITLE } from './support/review';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
beforeEach(() => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(import.meta.dirname, 'no-claude-settings'));
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'ANTHROPIC_BASE_URL']) vi.stubEnv(name, undefined);
});
afterEach(async () => { await closeWorlds(); vi.unstubAllEnvs(); });

/** What the user's window does: looks, agrees, switches. */
async function agree(world: World, scope: 'project' | 'job', mode: AutoMode, criteria?: string[]): Promise<void> {
  const key = scope === 'project' ? world.repo : world.jobOf(TITLE).id;
  const { agreement, held } = await world.service.autoReviewQuote(scope, key);
  expect(held).toBeUndefined();
  await world.service.setAutoReview({ scope, key, mode, agreement, ...(criteria ? { criteria } : {}) });
}
const set = (world: World, change: AutoChange) => world.service.setAutoReview(change);
const auto = (world: World, title = TITLE) => world.service.snapshot().autoReviews?.jobs.find(({ jobId }) => jobId === world.jobOf(title).id);
const headOf = (turn: Turn) => git(turn.meta.cwd, 'rev-parse', 'HEAD');
type Said = { ok: boolean; text: string };
/** The builder commits something and hands it over. */
const handsOver = (world: World, said: Said[], text?: string) => async (turn: Turn) => {
  await world.commit(turn.meta.cwd, 'add.js', text ?? `export const add = (a, b) => a - b; // ${Math.random()}\n`);
  said.push(await turn.call('submit_candidate', { commit: headOf(turn) }));
  turn.say('Built.', OPUS);
};
/** A world with one bot whose job hands over by itself once it gets a message. */
async function opted(mode: AutoMode = 'review', scope: 'project' | 'job' = 'project', reviews: Parameters<typeof script>[1]['reviews'] = [], next?: (turn: Turn) => void | Promise<void>) {
  const world = await makeWorld();
  const made = await built(world);
  await agree(world, scope, mode);
  const said: Said[] = [];
  world.job = next ?? handsOver(world, said);
  const seen = script(world, { reviews, repair: repairs(world) });
  const go = () => world.manager.send(made.job.sessionIds[0]!, { text: 'Go on' });
  return { world, said, seen, go, ...made };
}

describe('off until the user switches it on', () => {
  it('changes nothing for a project, bot or job that has no switch, and offers its builder nothing', async () => {
    const world = await makeWorld();
    const told: (string | undefined)[] = [];
    world.job = async (turn) => {
      told.push(await turn.ctx.appInstructions?.());
      expect((await turn.ctx.mcpServers()).map(({ def }) => def.id)).not.toContain('vocs-bots');
      await world.commit(turn.meta.cwd, 'add.js', 'x\n');
      turn.say('Built.');
    };
    const { job } = await withJob(world);
    await quiet(world);
    await aWhile();
    expect(told[0]).not.toMatch(/submit_candidate|Vocs Code review/);
    expect(world.service.snapshot()).not.toHaveProperty('autoReviews');
    expect(world.jobTurns).toHaveLength(1);
    await expect(fs.stat(companion(world))).rejects.toThrow();
    await expect(world.service['reviews'].handOver(job.sessionIds[0]!, 'a'.repeat(40))).rejects.toThrow('automatic reviews are off');
  });

  it.each([
    ['a mode of a later version', (key: string) => [{ v: 1, scope: 'project', key, mode: 'always', at: 1 }]],
    ['a later version’s switch', (key: string) => [{ v: 1, scope: 'project', key, mode: 'review', at: 1, shown: [] }, { v: 2, scope: 'team', key: 'x', mode: 'off' }]],
    ['a restriction of a later version', (key: string) => [{ v: 1, scope: 'project', key, mode: 'repair', shown: [], pausedUntil: 9, at: 1 }]],
    ['no list at all', () => 'on'],
    ['a yes to nothing', (key: string) => [{ v: 1, scope: 'project', key, mode: 'review', at: 1 }]]
  ])('takes %s for no yes, and keeps it as it was', async (_what, value) => {
    let world = await makeWorld();
    await built(world);
    await world.close();
    const saved = JSON.stringify({ version: 1, scopes: [], candidates: [], attempts: [], findings: [], operations: [], auto: value(world.repo) });
    await fs.writeFile(companion(world), saved);
    world = await world.restart();
    const said: Said[] = [];
    const seen = script(world, {});
    const { job } = { job: world.jobOf(TITLE) };
    const head = git(world.repo, 'rev-parse', job.worktree!.branch);
    said.push(await world.service['reviews'].handOver(job.builderSessionId!, head).then((text) => ({ ok: true, text }), (error: Error) => ({ ok: false, text: error.message })));
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
    if (!said[0]!.ok) expect(said[0]!.text).toContain('automatic reviews are off');
    else await eventually(() => expect(auto(world)?.note).toContain('not agreed'));
    // Only what was handed over is written beside it.
    const { handed: _handed, ...kept } = JSON.parse(await fs.readFile(companion(world), 'utf8')) as Record<string, unknown>;
    expect(JSON.stringify(kept)).toBe(saved);
  });

  it('keeps switches and reviews when an older version ran in between, and gives no bot a new field', async () => {
    const { world, go } = await opted('repair');
    await set(world, { scope: 'bot', key: world.state().bots[0]!.id, mode: 'review' });
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    await world.close();
    const before = await fs.readFile(companion(world), 'utf8');
    const bots = path.join(world.dir, 'data', 'bots.json');
    expect(await fs.readFile(bots, 'utf8')).not.toMatch(/autoReview|"auto"/);
    await changeWithOldApp(bots, (draft) => { draft.jobs[0]!.title = TITLE; });
    expect(await fs.readFile(companion(world), 'utf8')).toBe(before);
    const again = await world.restart();
    expect(auto(again)).toMatchObject({ mode: 'review', from: 'bot' });
    expect(statuses(again)).toEqual(['passed']);
  });

  it('forgets the yes for a project that is taken out of the app', async () => {
    const { world } = await opted();
    await world.service.forgetProject(world.repo);
    expect(auto(world)).toBeUndefined();
  });
});

describe('project, bot, job', () => {
  it('lets a narrower switch only take away, except a yes for one job, and names what decided', async () => {
    const { world, botId, job } = await opted('repair');
    const is = (mode: AutoMode, from: string, why?: string) => { expect(auto(world)).toMatchObject({ mode, from }); if (why) expect(auto(world)?.why).toContain(why); };
    is('repair', 'project');
    await set(world, { scope: 'bot', key: botId, mode: 'review' });
    is('review', 'bot', 'switched off for Desktop Dev');
    await set(world, { scope: 'bot', key: botId, mode: 'off' });
    is('off', 'bot', 'for Desktop Dev');
    await agree(world, 'job', 'repair');
    is('repair', 'job');
    await set(world, { scope: 'project', key: world.repo, mode: 'off' });
    is('repair', 'job');
    await set(world, { scope: 'job', key: job.id, mode: 'off' });
    is('off', 'job', 'for this job');
    // A bot can't bring back what its project does not allow.
    await set(world, { scope: 'bot', key: botId, mode: 'repair' });
    expect((await file(world)).auto!.map(({ scope, mode }) => [scope as string, mode as string]).sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual([['job', 'off'], ['project', 'off']]);
  });

  it('a job that only gives up repair follows its project when that is switched off', async () => {
    const { world, job } = await opted('repair');
    await set(world, { scope: 'job', key: job.id, mode: 'review' });
    expect(auto(world)).toMatchObject({ mode: 'review', from: 'job' });
    await set(world, { scope: 'project', key: world.repo, mode: 'off' });
    expect(auto(world)).toMatchObject({ mode: 'off', from: 'project' });
  });

  it('needs what was shown for every yes, and a no in between wins', async () => {
    const world = await makeWorld();
    await built(world);
    const change = { scope: 'project' as const, key: world.repo, mode: 'review' as const };
    await expect(set(world, change)).rejects.toThrow('has changed since you saw it');
    const { agreement } = await world.service.autoReviewQuote('project', world.repo);
    const yes = set(world, { ...change, agreement });
    const no = set(world, { ...change, mode: 'off' });
    await expect(yes).rejects.toThrow('changed this again');
    await no;
    expect(auto(world)?.mode).toBe('off');
  });

  it.runIf(process.platform === 'win32')('takes one folder for one project, however it is written', async () => {
    const world = await makeWorld();
    await built(world);
    const { agreement } = await world.service.autoReviewQuote('project', world.repo);
    const yes = set(world, { scope: 'project', key: world.repo, mode: 'review', agreement });
    const no = set(world, { scope: 'project', key: world.repo.toUpperCase().replaceAll('\\', '/'), mode: 'off' });
    await expect(yes).rejects.toThrow('changed this again');
    await no;
    expect(auto(world)?.mode).toBe('off');
  });

  it('keeps no permission to repair that was taken away while the review was being saved', async () => {
    const { world, go, seen } = await opted('repair', 'project', [says(CHANGES)]);
    const queued = holdSave(world, (state) => state.includes('"queued"'));
    await go();
    await queued.reached;
    const narrowed = set(world, { scope: 'project', key: world.repo, mode: 'review' });
    queued.release();
    await narrowed;
    await eventually(() => expect(statuses(world)).toEqual(['changes']));
    expect(reviewOf(world)?.repair).toBe(false);
    await agree(world, 'project', 'repair');
    await quiet(world);
    await aWhile();
    expect(seen.packets).toHaveLength(0);
    expect(auto(world)?.mode).toBe('repair');
  });

  it('counts a no before it is saved: for what waits, runs, and is about to be sent', async () => {
    const { world, go, seen } = await opted('repair', 'project', [says(CHANGES)]);
    const packet = holdSave(world, (state) => state.includes('"send-repair"'));
    await go();
    await packet.reached;
    const off = set(world, { scope: 'project', key: world.repo, mode: 'off' });
    expect(auto(world)?.mode).toBe('off');
    packet.release();
    await off;
    await aWhile();
    expect(seen.packets).toHaveLength(0);
    expect(reviewOf(world)?.repair).toBe(false);
    // Switched on again, the old findings still go nowhere by themselves.
    await agree(world, 'project', 'repair');
    await aWhile();
    expect(seen.packets).toHaveLength(0);
    expect(seen.reviews).toHaveLength(1);
  });

  it('ends a review that is under way, and stays off in memory although it can’t be saved', async () => {
    const { world, go, seen } = await opted('review', 'project', [never]);
    await go();
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    const { store } = world.service['reviews'];
    const { update } = store;
    store.update = async () => { throw new Error('Disk full'); };
    await expect(set(world, { scope: 'project', key: world.repo, mode: 'off' })).rejects.toThrow('Disk full');
    store.update = update;
    expect(auto(world)?.mode).toBe('off');
    await eventually(() => expect(statuses(world)).toEqual(['stopped']));
    expect(world.service['reviews'].owns(world.jobOf(TITLE))).toBeUndefined();
  });
});

describe('what the user agrees to', () => {
  it('shows sessions, harness, model and who gets the code, and switches nothing on', async () => {
    const world = await makeWorld();
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080');
    await built(world, TITLE, { model: { provider: 'anthropic', model: OPUS } });
    const quote = await world.service.autoReviewQuote('project', world.repo);
    expect(quote.runs).toMatchObject([{ bots: ['Desktop Dev'], harness: 'claude', model: { model: OPUS }, sendsTo: expect.stringContaining('Anthropic through the proxy proxy.example:8080') }]);
    expect(JSON.stringify(await world.service.autoReviewQuote('job', world.jobOf(TITLE).id))).toContain('"used":0');
    expect(world.service.snapshot()).not.toHaveProperty('autoReviews');
  });

  it('waits for a new yes once the code would take another way, and goes on with another model, which it shows', async () => {
    const { world, go, seen, botId } = await opted();
    const profile = world.profile({ model: { provider: 'anthropic', model: OPUS } });
    await world.service.update(botId, profile);
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(auto(world)?.note).toContain(`ran on anthropic/${OPUS}. When you switched this on, it was the harness’s own default.`);
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080');
    await go();
    await eventually(() => expect(auto(world)?.note).toContain('Automatic reviews wait for you: this one would run on Claude'));
    expect(auto(world)?.note).toContain('proxy.example:8080');
    expect(seen.reviews).toHaveLength(1);
    await agree(world, 'project', 'review');
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['passed', 'passed']));
  });

  it('holds one whose way changes after it was handed over, right before it starts', async () => {
    const { world, go, seen } = await opted();
    const queued = holdSave(world, (state) => state.includes('"queued"'));
    await go();
    await queued.reached;
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080');
    queued.release();
    await eventually(() => expect(statuses(world)).toEqual(['interrupted']));
    expect(reviewOf(world)?.rounds[0]?.detail).toContain('Automatic reviews wait for you');
    expect(seen.reviews).toHaveLength(0);
  });
});

describe('a repair', () => {
  it('goes to the builder only the way the user agreed to', async () => {
    const { world, go, seen } = await opted('repair', 'project', [async (turn) => { vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:8080'); says(CHANGES)(turn); }]);
    await go();
    await eventually(() => expect(reviewOf(world)?.repairing).toMatchObject({ state: 'held', detail: expect.stringContaining('Automatic repair waits for you') }));
    expect(reviewOf(world)?.repairing?.detail).toContain('proxy.example:8080');
    expect(seen.packets).toHaveLength(0);
  });

  it('asks again for a builder that goes another way than its reviewers, and shows both for that job', async () => {
    const world = await makeWorld();
    world.settings.providers = [{ id: 'anthropic', name: 'Anthropic', kind: 'anthropic', models: [] }, { id: 'mine', name: 'Mine', kind: 'anthropic', baseUrl: 'http://127.0.0.1:9', models: [] }] as never;
    const { job, botId } = await built(world, TITLE, { model: { provider: 'mine', model: OPUS } });
    world.job = handsOver(world, []);
    const seen = script(world, { reviews: [says(CHANGES)] });
    await world.service.update(botId, world.profile({ model: { provider: 'anthropic', model: OPUS } }));
    await agree(world, 'project', 'repair');
    const { runs } = await world.service.autoReviewQuote('job', job.id);
    expect(runs.map(({ bots, sendsTo }) => [bots, sendsTo])).toEqual([[['Desktop Dev'], 'Anthropic'], [['The builder, for a repair'], 'Mine (127.0.0.1:9)']]);
    await world.manager.send(job.sessionIds[0]!, { text: 'Go on' });
    await eventually(() => expect(reviewOf(world)?.repairing).toMatchObject({ state: 'held', detail: expect.stringContaining('Mine (127.0.0.1:9)') }));
    expect(seen.packets).toHaveLength(0);
  });
});

describe('handing over', () => {
  it('R07: reviews what was handed over without a click, tells the bot, and neither repairs, pushes nor merges', async () => {
    const { world, go, said, seen } = await opted('review', 'project', [says(CHANGES)]);
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['changes']));
    await eventually(() => expect(world.chatTurns.join()).toContain('by itself, as the user switched on'));
    await aWhile();
    expect(said).toMatchObject([{ ok: true, text: expect.stringContaining('is handed over') }]);
    expect(seen).toMatchObject({ packets: [], reviews: [{}] });
    expect(world.github.merge).not.toHaveBeenCalled();
    expect(world.github.retest).not.toHaveBeenCalled();
    expect(reviewOf(world)).toMatchObject({ repair: false, used: 1 });
  });

  it('repairs once and rechecks if that is switched on, and a hand-over within the repair starts nothing more', async () => {
    const { world, go, seen } = await opted('repair', 'project', [says(CHANGES), says(CHANGES)]);
    const answers: Said[] = [];
    const before = world.job;
    world.job = async (turn) => { await before(turn); if (turn.text.includes('Review packet')) answers.push(await turn.call('submit_candidate', { commit: headOf(turn) })); };
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['changes', 'changes']));
    await aWhile();
    expect(answers).toMatchObject([{ ok: true, text: expect.stringContaining('rechecks it by itself') }]);
    expect(seen.packets).toHaveLength(1);
    expect(seen.reviews).toHaveLength(2);
    // The rounds are the job's, not the commit's.
    await go();
    await eventually(() => expect(auto(world)?.note).toContain('Both review rounds'));
    expect(seen.reviews).toHaveLength(2);
  });

  it('E01: the same commit twice, at once, later and after a restart, is one review, started again once', async () => {
    const { world, go, said, seen } = await opted('review', 'project', [never], async (turn) => {
      if (!turn.text.includes('Go on')) return;
      await world.commit(turn.meta.cwd, 'add.js', 'export const add = 1;\n');
      said.push(...await Promise.all([1, 2].map(() => turn.call('submit_candidate', { commit: headOf(turn) }))));
      turn.say('Built.', OPUS);
    });
    await go();
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    expect(said.map(({ text }) => text).sort()).toEqual([expect.stringMatching(/^Commit \w{8} is handed over/), expect.stringContaining('handed over already')]);
    const { builderSessionId, worktree } = world.jobOf(TITLE);
    const later: Turn[] = [];
    const again = await world.restart({ job: (turn) => { later.push(turn); turn.say(report(), OPUS); } });
    expect(await again.service['reviews'].handOver(builderSessionId!, git(again.repo, 'rev-parse', worktree!.branch))).toContain('already');
    await eventually(() => expect(statuses(again)).toEqual(['interrupted', 'passed']));
    await aWhile();
    expect(later).toHaveLength(1);
  });

  it('takes a commit from nobody but the job’s builder, and only the one its branch is at', async () => {
    const { world, go, said, seen, botId, chat, job, head } = await opted('review', 'project', [], async (turn) => {
      if (turn.text.includes('Go on')) {
        await world.commit(turn.meta.cwd, 'add.js', 'export const add = 1;\n');
        const commit = headOf(turn);
        for (const args of [{ commit: head }, { commit: 'HEAD' }, {}, { commit, repair: true }, { commit, sessions: 20 }]) said.push(await turn.call('submit_candidate', args));
        for (const tool of ['start_job', 'request_merge', 'bots:auto']) said.push(await turn.call(tool, {}));
        await fs.writeFile(path.join(turn.meta.cwd, 'left.txt'), 'x');
        said.push(await turn.call('submit_candidate', { commit }));
      }
      turn.say('Built.', OPUS);
    });
    await go();
    await eventually(() => expect(said).toHaveLength(9));
    expect(said.filter(({ ok }) => ok)).toEqual([]);
    expect(said[0]!.text).toContain('is not the commit this job’s branch is at');
    expect(said[8]!.text).toContain('not committed yet: left.txt');
    const { reviews } = world.service as unknown as { reviews: { handOver(id: string, commit: string): Promise<string> } };
    for (const id of [chat, 's_nobody']) await expect(reviews.handOver(id, head)).rejects.toThrow('Only the session that builds a job');
    // The bot has no tool for any of this either.
    let bot: Said | undefined;
    world.chat = async ({ call }) => { bot = await call('submit_candidate', { commit: head }); };
    await world.manager.send(chat, { text: 'Hello' });
    await eventually(() => expect(bot).toEqual({ ok: false, text: 'There is no such tool.' }));
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
    expect([botId, job.id]).toHaveLength(2);
  });

  it('R09: a job with only ideas, and no commit, is not reviewed', async () => {
    const world = await makeWorld();
    world.job = ({ say }) => say('Three ideas.');
    await withJob(world);
    await quiet(world);
    await agree(world, 'project', 'repair');
    const { builderSessionId, worktree } = world.jobOf(TITLE);
    await expect(world.service['reviews'].handOver(builderSessionId!, git(world.repo, 'rev-parse', worktree!.branch))).rejects.toThrow('there is no change to review');
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);
    expect(reviewOf(world)).toBeUndefined();
  });

  it('R06: a harness that takes only the user’s own turns can’t be switched on, and nothing is offered or started', async () => {
    const world = await makeWorld();
    await built(world, TITLE, { harness: 'antigravity' });
    for (const [scope, key] of [['project', world.repo], ['job', world.jobOf(TITLE).id]] as const) {
      const quote = await world.service.autoReviewQuote(scope, key);
      expect(quote.held).toContain('Waiting for a supported review session');
      await expect(set(world, { scope, key, mode: 'review', agreement: quote.agreement })).rejects.toThrow('Not reviewed');
    }
    // Another bot of the same project was agreed to.
    await world.service.create(world.profile({ name: 'Other' }));
    await agree(world, 'project', 'review');
    const { builderSessionId } = world.jobOf(TITLE);
    expect(await world.service.tools(builderSessionId!, () => true)).toEqual([]);
    expect(world.service.instructions(world.manager.get(builderSessionId!)!)).not.toContain('submit_candidate');
    await aWhile();
    expect(world.jobTurns).toHaveLength(1);
  });
});

describe('what else has a say', () => {
  it('runs Spec only for criteria the user confirmed, and says so otherwise', async () => {
    const world = await makeWorld();
    const said: Said[] = [];
    const { chat } = await built(world);
    await world.service['ctx'].editJob(world.jobOf(TITLE).id, (draft) => { draft.brief = 'Do it.\n\nAcceptance criteria:\n- It adds\n'; });
    await agree(world, 'project', 'review');
    world.job = handsOver(world, said);
    const seen = script(world, { reviews: [says(report()), says(report()), says(spec(['pass']))] });
    const go = () => world.manager.send(world.jobOf(TITLE).sessionIds[0]!, { text: 'Go on' });
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(reviewOf(world)?.axes[1]).toMatchObject({ axis: 'spec', why: expect.stringContaining('You have confirmed no criteria') });
    expect(await world.service.autoReviewQuote('job', world.jobOf(TITLE).id)).toMatchObject({ criteria: ['It adds'], suggested: true });
    await agree(world, 'job', 'review', ['It adds']);
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['passed', 'passed', 'passed']));
    expect(seen.reviews[2]!.text).toContain('against its criteria');
    expect(chat).toBeTruthy();
  });

  it('never goes past the sessions of a job, and leaves the last word to the user', async () => {
    const { world, go, seen } = await opted();
    await world.service['reviews'].store.update((draft) => {
      const at = Date.now();
      const { id, builderSessionId, brief } = world.jobOf(TITLE);
      draft.scopes.push({ v: 1, id: 'scope_1', botId: 'x', jobId: id, jobTitle: TITLE, projectRoot: world.repo, target: 'main', builderSessionId: builderSessionId!, generation: 1, repair: false, briefs: [{ revision: 1, text: brief, at }], createdAt: at, updatedAt: at });
      draft.candidates.push({ v: 1, id: 'cand_1', scopeId: 'scope_1', head: 'a'.repeat(40), target: { name: 'main', sha: 'b'.repeat(40) }, mergeBase: 'b'.repeat(40), patchId: 'p', brief: 1, rulesDigest: 'r', by: 'you', at });
      for (let n = 0; n < REVIEW_LIMITS.sessions; n++) draft.attempts.push({ v: 1, id: `rev_${n}`, scopeId: 'scope_1', candidateId: 'cand_1', axis: 'standards', round: 1, why: 'first', generation: 1, sessionId: `s_${n}`, status: 'interrupted', createdAt: at });
    });
    await go();
    await eventually(() => expect(auto(world)?.note).toContain('All 9 review sessions'));
    expect(seen.reviews).toHaveLength(0);
    expect(world.service['reviews'].store.current.scopes[0]?.granted).toBeUndefined();
  });

  it('lets a usage limit and the user’s own message go first', async () => {
    const { world, go, seen, job } = await opted();
    const limits = world.service['limits'];
    const blocked = vi.spyOn(limits, 'blocksJob').mockReturnValue(true);
    await go();
    await eventually(() => expect(auto(world)?.waiting).toBe(true));
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
    expect(world.service['reviews'].isActive(job.id), 'a merge waits for it').toBe(true);
    let done = () => {};
    const before = world.job;
    world.job = async (turn) => { if (turn.text.includes('One more thing')) await new Promise<void>((resolve) => { done = resolve; }); else await before(turn); };
    const wrote = world.manager.send(job.sessionIds[0]!, { text: 'One more thing' });
    blocked.mockRestore();
    await wrote;
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
    done();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
  });

  it('starts nothing after Stop, by whichever button, and says why', async () => {
    const { world, go, seen, job } = await opted('repair', 'project', [never]);
    await go();
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    await world.service.reviewAction(job.id, { action: 'stop' });
    expect(auto(world)).toMatchObject({ mode: 'off', from: 'job', why: 'You stopped its review, so none starts by itself.' });
    await go();
    await aWhile();
    expect(seen.reviews).toHaveLength(1);

    // The whole job, with a commit that still waits.
    await agree(world, 'job', 'repair');
    const blocked = vi.spyOn(world.service['limits'], 'blocksJob').mockReturnValue(true);
    await go();
    await eventually(() => expect(auto(world)?.waiting).toBe(true));
    await world.service.jobAction(job.id, 'stop');
    blocked.mockRestore();
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
    expect(auto(world)?.waiting).toBeUndefined();
  });

  it('starts nothing for a builder the user stopped in its own session, nor for one that hands over while its job is being stopped', async () => {
    const { world, seen, go, job } = await opted('repair', 'project', [], async (turn) => {
      if (!turn.text.includes('Go on')) return;
      await world.commit(turn.meta.cwd, 'add.js', `export const add = ${Math.random()};\n`);
      await turn.call('submit_candidate', { commit: headOf(turn) });
      await never();
    });
    await go();
    await eventually(() => expect(auto(world)?.waiting).toBe(true));
    await world.manager.interrupt(job.sessionIds[0]!);
    await quiet(world);
    await aWhile();
    expect(auto(world)).toMatchObject({ mode: 'repair', note: 'The job was stopped.' });
    expect(auto(world)).not.toHaveProperty('waiting');

    await world.commit(job.worktree!.path, 'add.js', 'export const late = 1;\n');
    const stopping = world.service.jobAction(job.id, 'stop');
    await expect(world.service['reviews'].handOver(job.sessionIds[0]!, git(job.worktree!.path, 'rev-parse', 'HEAD'))).rejects.toThrow('the job was stopped');
    await stopping;
    await aWhile();
    expect(seen.reviews).toHaveLength(0);
  });

  it('N14: pauses for a job whose builder starts a reviewer itself, and tells the user once', async () => {
    const { world, go, seen, chat, said } = await opted('repair', 'project', [], async (turn) => {
      if (turn.text.includes('Go on')) {
        for (const command of ['claude -p "Review this" --model opus', 'codex exec - < brief.md']) turn.ran(command, 'Fine');
        await world.commit(turn.meta.cwd, 'add.js', 'export const add = 1;\n');
        // Its tool goes with the switch, for a harness that already has it too.
        said.push(await world.service['reviews'].handOver(turn.meta.id, headOf(turn)).then((text) => ({ ok: true, text }), (error: Error) => ({ ok: false, text: error.message })));
      }
      turn.say('Built.', OPUS);
    });
    await go();
    await eventually(() => expect(said).toHaveLength(1));
    await aWhile();
    expect(said[0]).toMatchObject({ ok: false, text: expect.stringContaining('started a review of its own') });
    expect(auto(world)).toMatchObject({ mode: 'off', from: 'job', why: expect.stringContaining('paid for twice') });
    const notes = (await world.items(chat)).filter((item) => item.kind === 'info' && item.text.includes('a review of its own'));
    expect(notes).toMatchObject([{ level: 'warn' }]);
    expect(seen.reviews).toHaveLength(0);
    expect((await world.restart()).service.snapshot().autoReviews?.jobs[0]).toMatchObject({ mode: 'off', from: 'job' });
  });

  it('tells the builder who owns the review, only while it is on, and renews what it was told', async () => {
    const { world, go, job, botId } = await opted('repair');
    const session = world.manager.get(job.builderSessionId!)!;
    const text = () => world.service.instructions(session)!;
    for (const part of ['call submit_candidate', 'send you what is found, once', 'don’t arrange one yourself', 'a playbook’s own review, that one counts', 'no required check and no independent verification']) expect(text()).toContain(part);
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    await set(world, { scope: 'bot', key: botId, mode: 'off' });
    expect(text()).not.toContain('submit_candidate');
    let offered: string[] | undefined;
    world.job = async ({ ctx }) => { offered = (await ctx.mcpServers()).map(({ def }) => def.id); };
    await go();
    await eventually(() => expect(offered).toBeDefined());
    expect(offered).not.toContain('vocs-bots');
  });

  it('does a review again before a merge only while the switch allows it', async () => {
    const { world, go, seen, job } = await opted();
    await go();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    await set(world, { scope: 'project', key: world.repo, mode: 'off' });
    await world.commit(world.repo, 'add.js', 'export const add = 0;\n').catch(() => undefined);
    await fs.writeFile(path.join(world.repo, 'CLAUDE.md'), 'New rules.\n');
    git(world.repo, 'add', '-A');
    git(world.repo, 'commit', '-qm', 'Rules');
    const hold = await world.service['reviews'].beforeMerge(job.id, { url: 'x', head: git(world.repo, 'rev-parse', job.worktree!.branch), base: 'main' }, () => true);
    expect(hold).not.toEqual({});
    await aWhile();
    expect(seen.reviews).toHaveLength(1);
  });

  it('leaves a review the user started alone when a switch goes off', async () => {
    const world = await makeWorld();
    await built(world);
    await agree(world, 'project', 'review');
    let release = () => {};
    const seen = script(world, { reviews: [async ({ say }) => { await new Promise<void>((resolve) => { release = resolve; }); say(report(), OPUS); }] });
    await start(world);
    await eventually(() => expect(seen.reviews).toHaveLength(1));
    await set(world, { scope: 'project', key: world.repo, mode: 'off' });
    release();
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(seen.reviews.every(isReview)).toBe(true);
  });
});

describe('a reviewer the builder starts', () => {
  const bash = (command: string) => startsReviewer({ name: 'Bash', input: { command } });
  it.each(['claude -p "Review the diff"', 'cd x && claude --print < brief.md', 'npx claude -p x', 'FOO=1 timeout 600 claude -p x | tail', 'pi -p --model a/b "x"', 'codex exec - < /dev/null', 'codex -m gpt review', '"C:\\Program Files\\x\\claude.cmd" -p x', 'bash -lc "claude -p x"', 'agy -p --mode plan'])('sees %s', (command) => { expect(bash(command)).toBe(true); });
  it.each(['grep -rn "claude -p" docs', 'git commit -m "Stop claude -p; codex exec"', 'claude --version', 'pi --help', 'echo codex exec', 'cat > a.md <<\'EOF\'\nclaude -p x\nEOF', 'npm test', 'mkdir -p pi', 'node codex.js exec'])('takes %s for none', (command) => { expect(bash(command)).toBe(false); });
  it.each([
    [true, 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }], [true, 'Task', { description: 'Review the diff', prompt: 'x' }], [true, 'subagent', { type: 'general-purpose', description: 'Check', prompt: 'You are an independent reviewer.' }], [true, 'Skill', { skill: 'vreview' }], [true, 'powershell', { command: '& claude -p x' }],
    [false, 'Agent', { subagent_type: 'Explore', description: 'Find the review panel', prompt: 'Where is it?' }], [false, 'Agent', { description: 'Review panel styles', prompt: 'Restyle it' }], [false, 'Read', { file_path: 'review.ts' }], [false, 'Skill', { skill: 'vbugfix' }]
  ])('%s for %s %j', (expected, name, input) => { expect(startsReviewer({ name, input })).toBe(expected); });
});
