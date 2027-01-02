import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ComputePeerPairing, identity } from '../src/main/bot-compute';
import { createComputeHost } from '../src/main/bot-compute-host';
import { computeChoice } from '../src/main/bot-compute-runtime';
import { closeWorlds, git, makeWorld } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
const fixture = vi.hoisted(() => ({ url: 'https://github.com/fixture/local/pull/1', head: '', branch: '', ready: false,
  create: vi.fn(), merge: vi.fn(), bare: '' }));
// Only the destination identity and GitHub responses are simulated. The ordinary commit,
// push, PR service, session transcript and both decision admissions are exercised.
vi.mock('../src/main/git/exec', async original => {
  const real = await original<typeof import('../src/main/git/exec')>();
  return { ...real, ghBin: () => 'fixture', gh: async (_cwd: string, args: string[]) => {
    if (args[0] !== 'pr' || args[1] !== 'create') throw Error('Unexpected fixture GitHub request');
    fixture.create(args);
    return { code: 0, stdout: fixture.url, stderr: '' };
  }, git: async (cwd: string, args: string[], timeout?: number) => {
    if (args[0] === 'remote' && args[1] === 'get-url' && args.includes('--all')) return { code: 0, stdout: 'https://github.com/fixture/local.git' };
    if (['push', 'fetch'].includes(args[0]!) && git(cwd, 'remote', 'get-url', 'origin') !== fixture.bare) throw Error('Non-local test remote');
    return real.git(cwd, args, timeout);
  } };
});
vi.mock('../src/main/git/github', async original => ({ ...await original<typeof import('../src/main/git/github')>(),
  gitPrFacts: async () => ({ url: fixture.url, head: fixture.head, branch: fixture.branch, base: 'main', state: 'open', merge: 'ready', checks: fixture.ready ? 'passed' : 'running' }),
}));
vi.mock('../src/main/git/pr-merge', () => ({
  previewMerge: async () => ({ head: fixture.head, base: 'main', drafts: { SQUASH: { title: 'Ship change', body: 'Reviewed' } } }),
  mergePullRequest: async (input: unknown, inline: boolean, wanted: () => boolean) => {
    if (!inline || !wanted()) throw Error('Unbound merge');
    fixture.merge(input); return { ok: true };
  },
}));
afterEach(closeWorlds);

it('inherits Pi, blocks missing sign-in before checkout, creates a local PR only after consent and gates a separate exact merge', async () => {
  const world = await makeWorld();
  const model = { provider: 'scripted', model: 'fixture' };
  const bot = await world.service.create(world.profile({ harness: 'pi', model }));
  const selection = computeChoice(bot, world.settings);
  expect(selection).toEqual({ runtime: 'pi', model });
  fixture.bare = join(world.dir, 'origin.git');
  git(world.repo, 'init', '--bare', '-q', fixture.bare);
  git(world.repo, 'config', 'user.name', 'Fixture'); git(world.repo, 'config', 'user.email', 'fixture@example.invalid');
  git(world.repo, 'config', 'commit.gpgsign', 'false');
  git(world.repo, 'remote', 'add', 'origin', fixture.bare);
  git(world.repo, 'push', '-q', 'origin', 'main');
  const key = generateKeyPairSync('ed25519').privateKey;
  const host = identity(key);
  const pc = new ComputePeerPairing(generateKeyPairSync('ed25519').privateKey);
  const { peer, peerNonce } = pc.begin(host);
  let signedIn = false;
  const service = createComputeHost(join(world.dir, 'host.sqlite'), key, {
    bots: world.service, sessions: world.manager, failed: vi.fn(), availability: async () => signedIn ? undefined : 'sign-in',
    binding: () => ({ ...selection, botId: bot.id, hostCap: 1, repository: 'fixture/local', base: 'main' }),
  });
  const { runner } = service;
  try {
    runner.enable();
    const pair = runner.begin(peer, peerNonce);
    const fp = pc.stage(pair);
    runner.accept(pair, pc.confirm(pair, fp), key, fp);
    const grant = await runner.link(peer, 'project', world.repo);
    const job = randomUUID();
    const scope = { version: 1, host, peer, grant, job };
    const start = { ...scope, kind: 'start', bot: 'pc', project: 'project', runtime: 'pi', model: 'fixture', prompt: 'edit', commit: git(world.repo, 'rev-parse', 'HEAD') };
    runner.receive(peer, start);
    await runner.pump();
    expect(runner.list()[0]?.tree).toBeUndefined();
    expect(JSON.stringify(runner.history(peer, job, 0))).toContain('Sign in on the host');
    signedIn = true;
    world.job = async ({ meta, say }) => { await writeFile(join(meta.cwd, 'app.txt'), 'from fixture\n'); say('Ready'); };
    await runner.pump();
    const entry = runner.list()[0]!;
    expect(world.manager.get(entry.local!)?.config.harness).toBe('pi');
    await vi.waitFor(() => expect(world.manager.activity(entry.local!).quiescent).toBe(true));
    const publish = await service.requestPublication(job, 'Change app', 'Fixture only');
    expect(fixture.create).not.toHaveBeenCalled();
    runner.answer(job, publish, true);
    await runner.pump();
    expect(fixture.create).toHaveBeenCalledOnce();
    expect(fixture.create.mock.calls[0]?.[0]).not.toContain('--draft');
    const pr = runner.list()[0]?.published;
    expect(pr?.url).toBe(fixture.url);
    fixture.branch = pr!.branch;
    fixture.head = git(fixture.bare, 'rev-parse', `refs/heads/${pr!.branch}`);
    expect(fixture.head).toBe(pr!.head);
    await expect(service.requestMerge(job, 'SQUASH')).rejects.toThrow('not ready');
    fixture.ready = true;
    const approval = await service.requestMerge(job, 'SQUASH');
    expect(fixture.merge).not.toHaveBeenCalled();
    runner.receive(peer, { ...scope, kind: 'answer', approval, seq: 1, allow: true });
    expect(() => runner.answer(job, approval, false)).toThrow();
    await runner.pump();
    expect(fixture.merge).toHaveBeenCalledExactlyOnceWith({ url: fixture.url, head: fixture.head, base: 'main', method: 'SQUASH', title: 'Ship change', body: 'Reviewed' });
  } finally { await service.close(); }
}, 30000);
