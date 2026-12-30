/**
 * R02, E02 on Pi: a review of a Pi job from the click to the result, for a builder on the CLI and on the SDK. The
 * reviewer is scripted, or with an installed Pi, as for `review-pi-escape.test.ts`, also the real one.
 */
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../src/main/harness/pi';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { closeWorlds, eventually, git, makeWorld, type World } from './support/bots';
import { built, CHANGES, CHECK, FAILS, quiet, report, reviewOf, says, script, start, statuses, TITLE } from './support/review';
import { scriptedModel, type ScriptedModel } from './support/scripted-model';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
const MODEL = { provider: 'scripted', model: 'scripted-model' };
const sdk = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const models: ScriptedModel[] = [];

afterEach(async () => { await closeWorlds(); await Promise.all(models.splice(0).map((model) => model.close())); vi.unstubAllEnvs(); });

let world: World;
let profile: string;
const put = (name: string, value: unknown) => fs.writeFile(path.join(profile, name), JSON.stringify(value));
const address = (url: string) => put('models.json', { providers: { scripted: { baseUrl: `${url}/v1`, api: 'openai-completions', models: [{ id: MODEL.model, name: 'Scripted' }] } } });
beforeEach(async () => {
  world = await makeWorld();
  profile = path.join(world.dir, 'profile');
  await fs.mkdir(profile);
  await put('auth.json', { scripted: { type: 'api_key', key: 'fixture-not-a-credential' } });
  await address('http://127.0.0.1:9');
  vi.stubEnv('PI_CODING_AGENT_DIR', profile);
  vi.stubEnv('PI_TELEMETRY', '0');
});

/** A job of a bot on Pi, whose builder ran on this runtime. */
async function builtOnPi(runtime: 'sdk' | 'cli', over: object = {}) {
  const made = await built(world, TITLE, { harness: 'pi', model: MODEL, effort: 'high', ...over });
  Object.assign(world.manager.get(made.job.builderSessionId!)!.config, { piRuntime: runtime });
  return made;
}

describe.each(['cli', 'sdk'] as const)('a job on Pi (%s)', (runtime) => {
  it('R02: reviews the commit in a fresh session with the job’s own settings and runtime, behind Pi’s gate', async () => {
    const { head, job } = await builtOnPi(runtime);
    let servers: unknown;
    const seen = script(world, { reviews: [async (turn) => { servers = await turn.ctx.mcpServers(); turn.say(report()); }] });
    expect(await quiet(world)).toMatchObject({ head, harness: 'pi', model: MODEL, effort: 'high', sendsTo: 'scripted (127.0.0.1:9)' });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    const [turn] = seen.reviews;
    expect(turn!.meta.config).toMatchObject({ harness: 'pi', piRuntime: runtime, model: MODEL, effort: 'high', permissionMode: 'plan' });
    expect(job.sessionIds).not.toContain(turn!.meta.id);
    expect(turn!.ctx.review?.gate.tools).toEqual(['read', 'grep', 'find', 'ls']);
    expect(turn!.ctx.review?.route).toBe('pi scripted http://127.0.0.1:9/v1');
    expect(servers).toEqual([]);
    expect(reviewOf(world)?.rounds[0]?.settings).toMatchObject({ harness: 'pi', asked: { model: MODEL, effort: 'high' } });
  });

  it('E02: an edit after handover changes nothing of what is reviewed', async () => {
    const { job } = await builtOnPi(runtime);
    let read = '';
    script(world, { reviews: [async (turn) => {
      await fs.writeFile(path.join(job.worktree!.path, 'add.js'), 'broken');
      read = await fs.readFile(path.join(turn.meta.cwd, 'source/add.js'), 'utf8');
      turn.say(report());
    }] });
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(read).toContain('a - b');
  });

  it('E02: starts neither reviewer once the code would go to another address than agreed', async () => {
    await builtOnPi(runtime);
    const seen = script(world, { reviews: [async (turn) => { await address('http://127.0.0.1:10'); turn.say(report()); }] });
    await start(world, false, TITLE, ['It adds.']);
    await eventually(() => expect(statuses(world)).toEqual(['passed', 'interrupted']));
    expect(seen.reviews).toHaveLength(1);
    expect(reviewOf(world)?.rounds[1]?.detail).toContain('The code would now go to scripted (127.0.0.1:10), not to scripted (127.0.0.1:9)');
  });
});

describe('what can be reviewed', () => {
  it('confirms a repair by a Pi builder in Pi’s own words', async () => {
    await builtOnPi('cli');
    script(world, { reviews: [says(CHANGES)], repair: async ({ meta: { cwd }, ctx, say }) => {
      const tool = (id: string, name: string, input: object, status: 'done' | 'error' = 'done', output = '') => ctx.emit({ type: 'item.upsert', item: { id, kind: 'tool', ts: Date.now(), name, input, status, output } });
      tool('p1', 'write', { path: 'tests/add.test.js', content: CHECK });
      tool('p2', 'bash', { command: 'npx vitest run tests/add.test.js' }, 'error', ` FAIL tests/add.test.js > adds\nAssertionError: ${FAILS}\n\n\nCommand exited with code 1`);
      tool('p3', 'edit', { path: 'add.js', edits: [{ oldText: 'a - b', newText: 'a + b' }] });
      tool('p4', 'bash', { command: 'npx vitest run tests/add.test.js' }, 'done', 'Tests  1 passed (1)');
      await fs.mkdir(path.join(cwd, 'tests'), { recursive: true });
      await fs.writeFile(path.join(cwd, 'tests/add.test.js'), CHECK);
      git(cwd, 'add', 'tests');
      await world.commit(cwd, 'add.js', 'export const add = (a, b) => a + b;\n');
      say('F1: fixed');
    } });
    await start(world, true);
    await eventually(() => expect(statuses(world)).toEqual(['changes', 'passed']));
    expect(reviewOf(world)?.rounds[0]?.findings[0]).toMatchObject({ proof: { state: 'confirmed', detail: 'It failed as described, and passed after the repair.' } });
  });

  it('lets builder and reviewer run on two of them, each by its own rules, and holds any other', async () => {
    const { job, botId } = await builtOnPi('sdk');
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(world.dir, 'no-claude-settings'));
    const seen = script(world, {});
    const builder = world.manager.get(job.builderSessionId!)!;
    builder.config.harness = 'claude';
    // The reviewer is on the bot's harness. The runtime of a session that isn't on Pi says nothing.
    await start(world);
    await eventually(() => expect(statuses(world)).toEqual(['passed']));
    expect(seen.reviews[0]!.meta.config).toMatchObject({ harness: 'pi' });
    builder.config.harness = 'codex';
    expect((await quiet(world)).held).toContain('The builder runs on Codex. Not reviewed.');
    builder.config.harness = 'pi';
    await world.service.update(botId, world.profile({ harness: 'antigravity' }));
    expect((await quiet(world)).held).toContain('can’t yet keep a Antigravity reviewer inside its copy');
  });

  it('is held with the reason where Pi is set up in a way a reviewer can’t follow', async () => {
    await builtOnPi('cli');
    await put('auth.json', { scripted: { type: 'api_key', key: '!get-key' } });
    expect((await quiet(world)).held).toBe('Pi signs in to scripted by running a command of yours. A reviewer may run nothing, so it can’t sign in that way. Not reviewed.');
  });
});

describe.runIf(sdk).each(['cli', 'sdk'] as const)('through the real Pi (%s)', (runtime) => {
  it('R02, E02: reviews the commit as it was handed over, for both reviewers', async () => {
    const { job } = await builtOnPi(runtime);
    const scripted = vi.mocked(createAdapter).getMockImplementation()!;
    const sessions: string[] = [];
    const file = path.join(job.worktree!.path, 'add.js');
    const model = await scriptedModel(async ({ step, system }) => {
      if (step === 0) { await fs.writeFile(file, 'MARKER-LATER'); return { calls: [{ tool: 'read', args: { path: 'source/add.js' } }, { tool: 'read', args: { path: file } }] }; }
      return { text: system.includes('"axis": "spec"') ? report({ axis: 'spec', criteria: [{ id: 'AC1', result: 'pass', seen: 'Read it.', evidence: ['add.js:1'] }] }) : report() };
    });
    models.push(model);
    await address(model.url);
    world.settings.pi = { ...world.settings.pi, extraArgs: [], sdkPath: sdk! };
    const shim = [path.resolve(sdk!, '../../.bin'), path.resolve(sdk!, '../../..')].map((at) => path.join(at, process.platform === 'win32' ? 'pi.cmd' : 'pi')).find((entry) => existsSync(entry))!;
    vi.mocked(createAdapter).mockImplementation((id, ctx) => {
      if (ctx.session().bot?.role !== 'review') return scripted(id, ctx);
      sessions.push(ctx.sessionId);
      return new PiAdapter(Object.assign(ctx, { runtime: { resolve: () => ({ path: shim }), resource: (...parts: string[]) => path.resolve('resources', ...parts) } as unknown as HarnessContext['runtime'] }));
    });
    await start(world, false, TITLE, ['It subtracts.']);
    await vi.waitFor(() => expect(statuses(world)).toEqual(['passed', 'passed']), { timeout: 60_000, interval: 100 });
    expect(new Set(sessions).size).toBe(2);
    expect(model.turns).toHaveLength(4);
    for (const turn of model.turns) expect(turn.tools.sort()).toEqual(['find', 'grep', 'ls', 'read']);
    for (const turn of model.turns.filter(({ step }) => step === 1)) {
      expect(turn.results[0]).toContain('a - b');
      expect(turn.results[1]).toContain('only read files in its review copy');
    }
    expect(JSON.stringify(model.turns.map(({ body }) => body))).not.toContain('MARKER-LATER');
    expect(reviewOf(world)?.rounds[0]?.settings).toMatchObject({ harness: 'pi', reported: { model: MODEL.model } });
    // Neither records, transcripts, saved reports nor the log hold the sign-in, and the folder it was in is gone.
    const data = path.join(world.dir, 'data');
    const holds = async () => (await Promise.all((await fs.readdir(data, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map(async (entry) => ({ name: path.join(entry.parentPath, entry.name), text: await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8').catch(() => '') })))).filter(({ name, text }) => text.includes('fixture-not-a-credential') || name.includes('pi-profile')).map(({ name }) => name);
    await vi.waitFor(async () => { expect(await holds()).toEqual([]); }, { timeout: 15_000, interval: 250 });
    expect(JSON.stringify(world.log.mock.calls)).not.toContain('fixture-not-a-credential');
  }, 90_000);
});
