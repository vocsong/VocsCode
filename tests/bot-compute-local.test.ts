import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { computeGit, localComputeJobs } from '../src/main/bot-compute-local';

it('routes a bound tool approval to the local session once-only option', async () => {
  const respondApproval = vi.fn(async () => {});
  const jobs = localComputeJobs({
    lookup: async () => undefined, schedule: async () => { throw Error('Unexpected launch'); },
    tool: (id, card) => {
      expect([id, card.revision]).toEqual(['local', 'revision']);
      return { session: 'session', once: 'allow-once', deny: 'deny' };
    }, merge: async () => { throw Error('Unexpected merge'); },
  }, { message: async () => '', stop: async () => true }, {
    create: async () => { throw Error('Unexpected session'); }, send: async () => {}, respondApproval,
  });
  await jobs.decide('local', { action: 'tool', card: 'card', summary: 'inspect', revision: 'revision' }, true);
  expect(respondApproval).toHaveBeenCalledWith('session', 'card', { optionId: 'allow-once' });
});

it('fetches only from a linked checkout, isolates dirty files and refuses a replaced remote', async () => {
  const root = mkdtempSync(join(tmpdir(), 'compute-git-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    git('init', '-q');
    git('remote', 'add', 'origin', root);
    writeFileSync(join(root, 'file'), 'committed');
    git('add', 'file');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
    const commit = git('rev-parse', 'HEAD');
    writeFileSync(join(root, 'file'), 'dirty');
    const link = await computeGit.inspect(root);
    const start = { kind: 'start', version: 1, bot: 'bot', project: 'project', host: '', peer: '', prompt: 'test', runtime: 'pi', model: 'test', job: randomUUID(), grant: randomUUID(), commit } as const;
    const tree = await computeGit.prepare(link, start);
    expect(readFileSync(join(tree.path, 'file'), 'utf8')).toBe('committed');
    expect(readFileSync(join(root, 'file'), 'utf8')).toBe('dirty');
    git('remote', 'set-url', 'origin', 'changed');
    await expect(computeGit.prepare(link, start)).rejects.toThrow('Relink');
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15000);
