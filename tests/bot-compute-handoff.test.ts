import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { identity } from '../src/main/bot-compute';
import { runnerChannel } from '../src/main/bot-compute-channel';
import { ComputeDelivery } from '../src/main/bot-compute-delivery';
import { directDial, listenCompute, lookupComputeGrant, pairCompute } from '../src/main/bot-compute-direct';
import type { ComputeClient } from '../src/main/bot-compute-direct-ports';
import { computeGit } from '../src/main/bot-compute-local';
import { ControllerQueue, HostRunner } from '../src/main/bot-compute-runner';

it('reopens an interrupted handoff, resumes host activity and reconciles a lost decision receipt once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const key = generateKeyPairSync('ed25519').privateKey;
  const host = identity(key);
  let local = '';
  const launch = vi.fn(async (start: { job: string }, tree: { path: string }, authorize: () => void) => {
    authorize();
    expect(readFileSync(join(tree.path, 'file'), 'utf8')).toBe('pinned');
    local = start.job;
    return local;
  });
  const decide = vi.fn(async () => {});
  const runner = new HostRunner(join(root, 'host.sqlite'), host, {
    check: () => {}, settings: () => ({ inheritedLimit: 1, hostCap: 1 }), unavailable: async () => undefined,
  }, { lookup: async id => id === local ? { id, ended: false } : undefined, startRestricted: launch,
    decide, stop: async () => true, message: async () => '' }, computeGit);
  const open = () => new ControllerQueue(join(root, 'pc.sqlite'));
  let queue = open();
  const compare = async (_: unknown, fp: string) => fp;
  const failed = vi.fn();
  const channel = runnerChannel(runner, key, compare, failed);
  expect(channel.endpoint.enabled()).toBe(false);
  runner.enable();
  channel.open();
  const drop = new Set(['accepted', 'applied']);
  const listener = await listenCompute({ ...channel.endpoint, receive: (peer, req, send, signal) =>
    channel.endpoint.receive(peer, req, async reply => {
      if (drop.delete(reply.kind)) throw Error('lost ACK');
      await send(reply);
    }, signal) }, '127.0.0.1', 0);
  try {
    git('init', '-q');
    git('remote', 'add', 'origin', root);
    writeFileSync(join(root, 'file'), 'pinned');
    git('add', 'file');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    writeFileSync(join(root, 'file'), 'not committed');
    let pinned = '';
    const client: ComputeClient = { key: generateKeyPairSync('ed25519').privateKey, compare,
      dial: directDial('127.0.0.1', listener.port), paired: async id => pinned === id, save: async pair => { pinned = pair.host; } };
    const { peer } = await pairCompute(client);
    const grant = await runner.link(peer, 'project', root);
    expect(await lookupComputeGrant(client, host, 'project')).toBe(grant);
    const job = randomUUID();
    queue.enqueue({ version: 1, kind: 'start', peer, host, grant, job, bot: 'test', project: 'project',
      runtime: 'claude', model: 'fixture', commit, prompt: 'change file' });
    const sync = () => new ComputeDelivery(queue, () => client).sync(job);
    await expect(sync()).rejects.toThrow();
    expect(() => queue.cancel(job)).toThrow();
    queue.close();
    await runner.pump();
    expect(launch).toHaveBeenCalledOnce();
    runner.publish(job, { channel: 'diff', value: { patch: 'while disconnected' } });
    const approval = runner.request(job, { card: 'card', revision: 'v1', action: 'tool', summary: 'change file' });
    queue = open();
    await sync();
    const receipt = queue.list()[0]?.receipt;
    expect(receipt).toBeTruthy();
    expect(queue.list()[0]?.events.slice(-2)).toMatchObject([{ channel: 'diff' }, { approval }]);
    queue.control(job, { kind: 'answer', approval, allow: true });
    await expect(sync()).rejects.toThrow();
    expect(() => runner.answer(job, approval, false)).toThrow();
    queue.close();
    queue = open();
    await sync();
    expect(queue.list()[0]).toMatchObject({ receipt, seq: 1 });
    expect(decide).toHaveBeenCalledOnce();
    expect(launch).toHaveBeenCalledOnce();
    expect(failed).not.toHaveBeenCalled();
  } finally {
    listener.close(); queue.close(); runner.close(); rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
