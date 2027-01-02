import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { link, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ComputePeerPairing, identity } from '../src/main/bot-compute';
import { createComputeHost } from '../src/main/bot-compute-host';
import { computeFile } from '../src/main/bot-compute-gate';
import { closeWorlds, git, makeWorld } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
afterEach(closeWorlds);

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
