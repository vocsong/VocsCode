import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ComputePeerPairing, identity } from '../src/main/bot-compute';
import { ControllerQueue, HostRunner } from '../src/main/bot-compute-runner';
import type { Start } from '../src/shared/bot-compute-runner';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()?.(); });
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'compute-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const key = generateKeyPairSync('ed25519').privateKey;
  const host = identity(key);
  const client = new ComputePeerPairing(generateKeyPairSync('ed25519').privateKey);
  const { peer, peerNonce } = client.begin(host);
  const local = new Map<string, { id: string; ended: boolean }>();
  const jobs = {
    lookup: async (id: string) => local.get(id),
    startRestricted: vi.fn(async (start: Start) => {
      local.set(start.job, { id: start.job, ended: false });
      return start.job;
    }),
    decide: vi.fn(async () => {}), stop: vi.fn(async () => true), message: vi.fn(async () => ''),
  };
  const policy = { check: vi.fn(), settings: () => ({ inheritedLimit: 1, hostCap: 2 }), unavailable: async () => undefined };
  function open() {
    const runner = new HostRunner(join(dir, 'mac'), host, policy, jobs, {
      inspect: async checkout => ({ checkout, identity: 'repo' }), prepare: async () => ({ path: 'tree', branch: 'job' }),
    });
    cleanup.push(() => runner.close());
    return runner;
  }
  const runner = open();
  runner.enable();
  const pair = runner.begin(peer, peerNonce);
  const compared = client.stage(pair);
  runner.accept(pair, client.confirm(pair, compared), key, compared);
  const grant = await runner.link(peer, 'project', 'root');
  const start: Start = { version: 1, kind: 'start', host, peer, grant, job: randomUUID(), project: 'project', bot: 'bot',
    prompt: 'test', runtime: 'pi', model: 'model', commit: 'a'.repeat(40) };
  return { runner, open, jobs, start, peer, policy, dir };
}

it.each(['current', 'legacy'])('stop supersedes blocked controls across restart (%s)', async format => {
  const { runner, open, jobs, start, peer, dir, policy } = await setup();
  runner.receive(peer, start);
  await runner.pump();
  jobs.message.mockRejectedValueOnce(Error('unknown outcome'));
  const follow = { ...scope(start), kind: 'followUp', prompt: 'first', seq: 1 };
  runner.receive(peer, follow);
  await runner.pump();
  expect(runner.list()[0]?.uncertain?.kind).toBe('followUp');
  runner.receive(peer, { ...follow, prompt: 'second', seq: 2 });
  const approval = runner.request(start.job, { action: 'tool', summary: 'read', card: 'A', revision: '1' });
  runner.receive(peer, { ...scope(start), kind: 'answer', approval, allow: true, seq: 3 });
  const blocked = runner.list()[0]?.pending ?? [];
  const stop = { ...scope(start), kind: 'stop', seq: 4 };
  runner.receive(peer, stop);
  runner.close();
  if (format === 'legacy') {
    const db = new DatabaseSync(join(dir, 'mac'));
    try {
      db.prepare("UPDATE snapshot SET data=json_set(data, '$.jobs[0].pending', json(?))").run(JSON.stringify([...blocked, stop]));
    } finally { db.close(); }
  }
  const mac = open();
  if (format === 'legacy') jobs.stop.mockRejectedValueOnce(Error('unknown stop outcome'));
  policy.check.mockImplementationOnce(() => { throw Error('temporarily denied'); });
  await mac.pump();
  expect(jobs.stop).not.toHaveBeenCalled();
  await mac.pump();
  expect(jobs.stop).toHaveBeenCalledWith(start.job, true);
  await mac.pump();
  mac.close();
  const restarted = open();
  await restarted.pump();
  expect(() => restarted.receive(peer, { ...follow, seq: 5 })).toThrow('Job closed');
  expect(() => restarted.receive(peer, { ...stop, seq: 5 })).toThrow('Job closed');
  expect(jobs.stop).toHaveBeenCalledTimes(1);
  expect(jobs.message).toHaveBeenCalledTimes(1);
  expect(jobs.decide).not.toHaveBeenCalled();
  expect(restarted.list()[0]?.pending).toEqual([]);
});

it('pins first attempt through lost ACK and both restarts; reconciles an ambiguous launch exactly once', async () => {
  const { runner, open, jobs, start, peer, dir } = await setup();
  const path = join(dir, 'pc');
  const queue = new ControllerQueue(path);
  queue.enqueue(start);
  queue.close();
  const pc = new ControllerQueue(path);
  cleanup.push(() => pc.close());
  const first = runner.receive(peer, pc.attempt(start.job));
  expect(() => pc.cancel(start.job)).toThrow();
  const launch = jobs.startRestricted.getMockImplementation()!;
  jobs.startRestricted.mockImplementationOnce(async s => { await launch(s); throw Error('lost'); });
  await runner.pump();
  runner.close();
  const mac = open();
  const retry = mac.receive(peer, pc.attempt(start.job));
  expect(retry).toEqual(first);
  pc.accept(start.host, retry);
  await mac.pump();
  expect(jobs.startRestricted).toHaveBeenCalledTimes(1);
  expect(mac.history(peer, start.job, 0).at(-1)).toMatchObject({ channel: 'status', payload: '{"state":"running"}' });
});

it('serializes capacity reservations, denies revoked history, controls and pending launches', async () => {
  const { runner, jobs, start, peer } = await setup();
  for (const bot of ['bot', 'bot', 'two', 'three']) runner.receive(peer, { ...start, job: bot === 'bot' && !runner.list().length ? start.job : randomUUID(), bot });
  await Promise.all([runner.pump(), runner.pump()]);
  expect(jobs.startRestricted.mock.calls.map(([s]) => s.bot)).toEqual(['bot', 'two']);
  runner.revoke(start.grant);
  expect(() => runner.history(peer, start.job, 0)).toThrow();
  expect(() => runner.receive(peer, { ...scope(start), kind: 'stop', seq: 1 })).toThrow();
  await runner.pump();
  expect(jobs.startRestricted).toHaveBeenCalledTimes(2);
});
function scope({ host, peer, job, grant, version }: Start) { return { host, peer, job, grant, version }; }

it('binds the first answer to an immutable card and checks policy again before delivery', async () => {
  const { runner, jobs, start, peer, policy } = await setup();
  runner.receive(peer, start);
  await runner.pump();
  const card = { action: 'tool' as const, summary: 'read', card: 'A', revision: '1' };
  const approval = runner.request(start.job, card);
  card.revision = '2';
  runner.receive(peer, { ...scope(start), kind: 'answer', approval, allow: true, seq: 1 });
  expect(() => runner.answer(start.job, approval, false)).toThrow();
  await runner.pump();
  expect(jobs.decide).toHaveBeenCalledWith(start.job, { ...card, revision: '1' }, true);
  policy.check.mockImplementation(() => { throw Error('denied'); });
  expect(() => runner.history(peer, start.job, 0)).toThrow('denied');
});

it('rejects malformed updates and cursor gaps without advancing, deduplicates replay', async () => {
  const { runner, start, peer, dir } = await setup();
  const queue = new ControllerQueue(join(dir, 'controller'));
  cleanup.push(() => queue.close());
  queue.enqueue(start);
  queue.accept(start.host, runner.receive(peer, queue.attempt(start.job)));
  const frame = runner.history(peer, start.job, 0)[0];
  expect(() => queue.accept(start.host, { ...frame, payload: '{"state":"queued","shell":true}' })).toThrow();
  expect(() => queue.accept(start.host, { ...frame, cursor: 2 })).toThrow('Resume after 0');
  expect(queue.accept(start.host, frame)).toBe(true);
  expect(queue.accept(start.host, frame)).toBe(false);
});

it('denies a queued job revoked before startup even with free slots', async () => {
  const { runner, open, jobs, start, peer } = await setup();
  expect(runner.lookupGrant(peer, start.project)).toBe(start.grant);
  expect(runner.lookupGrant(start.host, start.project)).toBeUndefined();
  expect(runner.lookupGrant(peer, `${start.project} `)).toBeUndefined();
  runner.receive(peer, start);
  runner.revoke(start.grant);
  expect(runner.lookupGrant(peer, start.project)).toBeUndefined();
  runner.close();
  const restarted = open();
  expect(restarted.lookupGrant(peer, start.project)).toBeUndefined();
  await restarted.pump();
  expect(jobs.startRestricted).not.toHaveBeenCalled();
});
