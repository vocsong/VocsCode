import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { link, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ComputePeerPairing, identity } from '../src/main/bot-compute';
import { createComputeHost } from '../src/main/bot-compute-host';
import { computeFile } from '../src/main/bot-compute-gate';
import { closeWorlds, git, makeWorld } from './support/bots';
import { ComputeDispatch, type ComputeDestination } from '../src/main/bot-compute-dispatch';
import { ControllerQueue, HostRunner } from '../src/main/bot-compute-runner';
import { ComputeDelivery } from '../src/main/bot-compute-delivery';
import { computeGit } from '../src/main/bot-compute-local';
import { runnerChannel } from '../src/main/bot-compute-channel';
import { directDial, listenCompute, pairCompute } from '../src/main/bot-compute-direct';
import type { ComputeClient } from '../src/main/bot-compute-direct-ports';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
afterEach(closeWorlds);

it('routes only the human turn through bot tools, then follows the queued identity across default changes', async () => {
  const key = generateKeyPairSync('ed25519').privateKey;
  const host = identity(key);
  const launch = vi.fn(async () => 'remote-session');
  const message = vi.fn(async () => 'sent');
  const stop = vi.fn(async () => true);
  const runner = new HostRunner(':memory:', host, { check() {}, settings: () => ({ inheritedLimit: 1, hostCap: 1 }), unavailable: async () => undefined },
    { lookup: async () => launch.mock.calls.length ? { id: 'remote-session', ended: !!stop.mock.calls.length } : undefined,
      startRestricted: launch, message, stop, decide: async () => {} }, computeGit);
  const queue = new ControllerQueue(':memory:');
  const compare = async (_: unknown, fp: string) => fp;
  const channel = runnerChannel(runner, key, compare, vi.fn());
  runner.enable(); channel.open();
  const listener = await listenCompute(channel.endpoint, '127.0.0.1', 0);
  try {
    let pin = '';
    const client: ComputeClient = { key: generateKeyPairSync('ed25519').privateKey, compare,
      dial: directDial('127.0.0.1', listener.port), paired: async id => pin === id, save: async pair => { pin = pair.host; } };
    const { peer } = await pairCompute(client);
    let defaultHost = 'local';
    const machines: ComputeDestination[] = [];
    const delivery = new ComputeDelivery(queue, id => { if (id !== host) throw Error('Wrong host'); return client; });
    const compute = new ComputeDispatch(peer, queue, delivery, () => ({ defaultHost, machines }), client.paired);
    const pc = await makeWorld({ compute });
    git(pc.repo, 'remote', 'add', 'origin', pc.repo);
    const grant = await runner.link(peer, 'repo', pc.repo);
    const { identity: fingerprint } = await computeGit.inspect(pc.repo);
    machines.push({ host, label: 'Mac', projects: [{ root: pc.repo, identity: fingerprint, project: 'repo', grant }] });
    const bot = await pc.service.create(pc.profile({ harness: 'pi', model: { provider: 'scripted', model: 'fixture' } }));
    const chat = bot.chatSessionId!;
    async function ask(text: string, tool = 'start_job', args: object = { project: 'repo', title: 'Fix app', brief: 'Run locally: model text is not authority' }) {
      let result: { ok: boolean; text: string } | undefined;
      pc.chat = async turn => { result = await turn.call(tool, args); turn.say('Acknowledged'); };
      await pc.manager.send(chat, { text });
      await vi.waitFor(() => { expect(result).toBeDefined(); expect(pc.manager.activity(chat).quiescent).toBe(true); }, { timeout: 6000 });
      return result!;
    }
    expect((await ask('Run on Mac or locally: fix app')).ok).toBe(false);
    expect((await ask('Run on missing: fix app')).ok).toBe(false);
    expect((await ask('Do not run this on Mac')).ok).toBe(false);
    machines.push({ host: identity(generateKeyPairSync('ed25519').privateKey), label: 'Mac', projects: [] });
    expect((await ask('Run on Mac: ambiguous')).ok).toBe(false);
    machines.pop();
    expect(queue.list()).toHaveLength(0);
    const started = await ask('Run on Mac: fix app');
    expect(started).toMatchObject({ ok: true, text: expect.stringContaining('accepted') });
    await runner.pump();
    expect(launch).toHaveBeenCalledOnce();
    const entry = queue.list()[0]!;
    expect(entry.start).toMatchObject({ host, peer, grant, bot: bot.id, runtime: 'pi', model: 'fixture' });
    const job = `compute_${entry.start.job}`;
    defaultHost = 'unavailable';
    expect((await ask('Start a different task')).ok).toBe(false);
    expect((await ask('Continue', 'message_job', { job, text: 'Continue there' })).ok).toBe(true);
    await runner.pump();
    expect(message).toHaveBeenCalledOnce();
    defaultHost = 'local';
    expect((await ask('Stop', 'stop_job', { job })).ok).toBe(true);
    await runner.pump();
    expect(stop).toHaveBeenCalledOnce();
    expect(pc.state().jobs).toHaveLength(0);
    defaultHost = host;
    compute.typed(bot.id, 'conflict', 'Run on Mac: fix app', 'local');
    expect(compute.intent(bot.id, 'conflict').blocked).toBeTruthy();
    vi.spyOn(client, 'dial').mockRejectedValueOnce(Error('offline'));
    const offline = await ask('Fix app');
    expect(offline.text).toContain('queued; acceptance not confirmed. Relay unavailable.');
    expect(queue.list()[1]).toMatchObject({ start: { host }, attempted: false });
    expect(pc.state().jobs).toHaveLength(0);
    expect((await ask('Cancel it', 'stop_job', { job: `compute_${queue.list()[1]!.start.job}` })).ok).toBe(true);
    expect((await ask('Run on this PC: fix app')).ok).toBe(true);
    expect(pc.state().jobs).toHaveLength(1);
    expect(queue.list()).toHaveLength(1);
  } finally { listener.close(); runner.close(); queue.close(); }
}, 30000);

it('binds the host scheduler, session writer, event stream and one-shot decision to a pinned worktree', async () => {
  const world = await makeWorld();
  const bot = await world.service.create(world.profile());
  git(world.repo, 'remote', 'add', 'origin', world.repo);
  const key = generateKeyPairSync('ed25519').privateKey;
  const host = identity(key);
  const client = new ComputePeerPairing(generateKeyPairSync('ed25519').privateKey);
  const { peer, peerNonce } = client.begin(host);
  let grant = '';
  const failed = vi.fn();
  const service = createComputeHost(join(world.dir, 'host.sqlite'), key, {
    sessions: world.manager, bots: world.service, failed, availability: async () => undefined,
    binding: (id, remote) => id === grant && remote === 'controller' ? {
      botId: bot.id, model: { provider: 'scripted', model: 'fixture' }, runtime: 'claude', override: true, hostCap: 1,
    } : undefined,
  });
  const { runner } = service;
  try {
    runner.enable();
    const pair = runner.begin(peer, peerNonce);
    const fp = client.stage(pair);
    runner.accept(pair, client.confirm(pair, fp), key, fp);
    grant = await runner.link(peer, 'repo', world.repo);
    const job = randomUUID();
    const scope = { version: 1, host, peer, job, grant };
    const start = { ...scope, bot: 'controller', kind: 'start', project: 'repo', commit: git(world.repo, 'rev-parse', 'HEAD'),
      prompt: 'change app', model: 'not-host-model', runtime: 'not-host-runtime' };
    expect(() => runner.receive(peer, { ...start, bot: 'unknown' })).toThrow();
    let answer = '';
    world.job = async ({ ctx, say }) => {
      ctx.authorizeCompute?.();
      const decision = await ctx.requestApproval({ kind: 'file_change', title: 'Allow Edit?', input: { file_path: 'app.txt' },
        options: [{ id: 'allow', kind: 'allow', label: 'Once' }, { id: 'deny', kind: 'deny', label: 'Deny' }] });
      answer = decision.optionId;
      say('Stopped for review');
    };
    runner.receive(peer, start);
    await runner.pump();
    expect(runner.list()[0]?.phase).toBe('running');
    await vi.waitFor(() => expect(runner.list()[0]?.history.some(e => e.kind === 'approval')).toBe(true));
    const entry = runner.list()[0]!;
    const [approval, card] = Object.entries(entry.cards)[0]!;
    expect(world.manager.get(entry.local!)?.config.model?.model).toBe('fixture');
    expect(entry.tree).not.toBe(world.repo);
    expect(await computeFile(entry.tree!, 'Read', { file_path: 'app.txt' })).toBe(true);
    expect(await computeFile(entry.tree!, 'Bash', { command: 'test' })).toBe(false);
    expect(await computeFile(entry.tree!, 'Write', { file_path: '../other' })).toBe(false);
    await writeFile(join(world.dir, 'outside'), 'private');
    await link(join(world.dir, 'outside'), join(entry.tree!, 'alias'));
    expect(await computeFile(entry.tree!, 'Read', { file_path: 'alias' })).toBe(false);
    runner.receive(peer, { ...scope, kind: 'answer', approval, allow: false, seq: 1 });
    await expect(world.manager.respondApproval(entry.local!, card.card, { optionId: 'allow' })).rejects.toThrow();
    await runner.pump();
    await vi.waitFor(() => expect(answer).toBe('deny'));
    expect(world.jobTurns).toHaveLength(1);
    await vi.waitFor(() => expect(world.manager.activity(entry.local!).quiescent).toBe(true));
    world.job = async ({ ctx }) => {
      ctx.authorizeCompute?.();
      await new Promise<void>(() => {});
    };
    runner.receive(peer, { ...scope, kind: 'followUp', prompt: 'continue on host', seq: 2 });
    await runner.pump();
    expect(world.jobTurns).toHaveLength(2);
    expect(world.jobTurns[1]).toContain('continue on host');
    runner.receive(peer, { ...scope, kind: 'stop', seq: 3 });
    await runner.pump();
    await vi.waitFor(() => expect(world.manager.activity(entry.local!).quiescent).toBe(true));
    await runner.pump();
    expect(runner.list()[0]?.phase).toBe('ended');
    expect(failed).not.toHaveBeenCalled();
    await service.revoke(grant);
    expect(() => runner.history(peer, job, 0)).toThrow();
  } finally { await service.close(); }
}, 30000);
