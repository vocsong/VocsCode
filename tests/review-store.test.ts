/** The file with the reviews: what an older app leaves of it, and what happens when it can't be read or written (N05, E17). */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotPrivateFiles } from '../src/main/bots/private-files';
import { BotStore } from '../src/main/bots/store';
import { ReviewStore } from '../src/main/review/store';
import type { BotJob } from '../src/shared/bots';
import type { ReviewState } from '../src/shared/review';
import { changeWithOldApp } from './support/bots-store-4da92f6d';
import { injectDiskFull } from './support/disk-full';

const dirs: string[] = [];
async function home(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-review-store-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const job = (id: string): BotJob => ({ id, botId: 'bot_a', title: id, brief: 'Do it', projectRoot: 'C:/repo', createdAt: 1, updatedAt: 1, sessionIds: ['s_helper', 's_builder'], builderSessionId: 's_builder', extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} });

function fill(draft: ReviewState, jobId: string): void {
  const scopeId = `scope_${jobId}`;
  draft.scopes.push({ v: 1, id: scopeId, botId: 'bot_a', jobId, jobTitle: jobId, projectRoot: 'C:/repo', target: 'develop', builderSessionId: 's_builder', generation: 1, repair: true, briefs: [{ revision: 1, text: 'Do it', at: 1 }], createdAt: 1, updatedAt: 1 });
  draft.candidates.push({ v: 1, id: `cand_${jobId}`, scopeId, head: 'a'.repeat(40), target: { name: 'develop', sha: 'b'.repeat(40) }, mergeBase: 'b'.repeat(40), patchId: 'p', brief: 1, rulesDigest: 'r', by: 'you', at: 1 });
  draft.attempts.push({ v: 1, id: `rev_${jobId}`, scopeId, candidateId: `cand_${jobId}`, axis: 'standards', round: 1, why: 'first', generation: 1, sessionId: 's_review', status: 'changes', createdAt: 1 });
  draft.findings.push({ v: 1, id: `find_${jobId}`, attemptId: `rev_${jobId}`, ref: 'F1', classification: 'defect', impact: 'i', location: 'a.ts:1', expected: 'e', observed: 'o', path: [], actionable: true });
  draft.operations.push({ v: 1, id: `op_${jobId}`, scopeId, attemptId: `rev_${jobId}`, action: 'send-repair', generation: 1, head: 'a'.repeat(40), state: 'intent', at: 1 });
}

describe('N05: an older app opens the profile and it comes back', () => {
  it('leaves the reviews byte for byte as they were, with the builder it drops from its own file', async () => {
    const dir = await home();
    const bots = new BotStore(dir);
    await bots.update((draft) => { draft.jobs.push(job('job_open'), job('job_done')); });
    const reviews = new ReviewStore(dir);
    await reviews.update((draft) => { fill(draft, 'job_open'); fill(draft, 'job_done'); });
    const before = await fs.readFile(reviews.file);

    await changeWithOldApp(bots.file, (state) => {
      for (const entry of state.jobs) if (entry.id === 'job_open') entry.title = 'Changed there'; else entry.ended = { outcome: 'dropped', summary: '', at: 2 };
    });
    expect(await fs.readFile(bots.file, 'utf8')).not.toContain('builderSessionId');
    expect((await fs.readFile(reviews.file)).equals(before)).toBe(true);

    const again = new ReviewStore(dir);
    await again.load();
    expect(again.problem).toBeUndefined();
    expect(again.current).toEqual(reviews.current);
    expect(again.current.scopes.map((scope) => scope.builderSessionId)).toEqual(['s_builder', 's_builder']);
  });

  it('E17: writes nothing for a profile whose jobs were never reviewed', async () => {
    const dir = await home();
    await new BotStore(dir).update((draft) => { draft.jobs.push(job('job_open')); });
    await new ReviewStore(dir).load();
    expect(await fs.readdir(dir)).toEqual(['bots.json']);
  });
});

describe('a file that can’t be used', () => {
  it.each([['broken', '{"version":1,'], ['of a newer version', '{"version":2,"scopes":[]}'], ['with an axis this version doesn’t know', JSON.stringify({ version: 1, scopes: [], candidates: [], findings: [], operations: [], attempts: [{ axis: 'speed' }] })]])('%s: is left alone, and says reviews are off', async (_name, text) => {
    const dir = await home();
    const store = new ReviewStore(dir);
    await fs.writeFile(store.file, text);
    await store.load();
    expect(store.problem).toMatch(/reviews are off/);
    await expect(store.update((draft) => { fill(draft, 'job_a'); })).rejects.toThrow('reviews are off');
    expect(await fs.readFile(store.file, 'utf8')).toBe(text);
  });

  it('keeps the last saved state when a write fails, and works again afterwards', async () => {
    const store = new ReviewStore(await home());
    await store.update((draft) => { fill(draft, 'job_a'); });
    const before = await fs.readFile(store.file, 'utf8');
    const restore = await injectDiskFull();
    await expect(store.update((draft) => { fill(draft, 'job_b'); })).rejects.toThrow();
    restore();
    expect(store.current.scopes).toHaveLength(1);
    expect(await fs.readFile(store.file, 'utf8')).toBe(before);
    await store.update((draft) => { fill(draft, 'job_c'); });
    expect(store.current.scopes.map((scope) => scope.jobId)).toEqual(['job_a', 'job_c']);
  });

  it('keeps what a later version added to a record', async () => {
    const store = new ReviewStore(await home());
    await store.update((draft) => { fill(draft, 'job_a'); });
    const raw = JSON.parse(await fs.readFile(store.file, 'utf8')) as { scopes: object[] };
    Object.assign(raw.scopes[0] ?? {}, { later: 'kept' });
    await fs.writeFile(store.file, JSON.stringify(raw));
    const again = new ReviewStore(path.dirname(store.file));
    await again.update((draft) => { fill(draft, 'job_b'); });
    expect(JSON.parse(await fs.readFile(store.file, 'utf8'))).toMatchObject({ scopes: [{ later: 'kept' }, {}] });
  });
});

describe('long texts', () => {
  it('are found by hash, refused once changed, and removed with their job', async () => {
    const dir = await home();
    const store = new ReviewStore(dir);
    const name = await store.keep('the report');
    await store.update((draft) => { fill(draft, 'job_a'); for (const attempt of draft.attempts) attempt.report = name; });
    expect(await store.kept(name)).toBe('the report');
    const file = path.join(dir, 'review-artifacts', name);
    await fs.writeFile(file, 'another report');
    expect(await store.kept(name)).toBeUndefined();
    expect(await store.kept('../bots.json')).toBeUndefined();
    await store.forget(['scope_job_a']);
    expect(store.current).toEqual({ version: 1, scopes: [], candidates: [], attempts: [], findings: [], operations: [] });
    await expect(fs.stat(file)).rejects.toThrow('ENOENT');
  });
});

it('the file, its unfinished writes and other spellings of its name are refused to agents', async () => {
  const dir = await home();
  const guard = new BotPrivateFiles(dir);
  const names = ['bot-reviews.json', 'own-reviews.json', 'own-reviews.json.1.2.3.tmp', 'bot-reviews.json.1.2.3.tmp', ...(process.platform === 'win32' ? ['BOT-Reviews.JSON', 'bot-reviews.json::$DATA'] : [])];
  for (const name of names) expect(await guard.blocks(path.join(dir, name)), name).toBe(true);
  expect(await guard.blocks(path.join(dir, 'bot-reviews.txt'))).toBe(false);
  const { pathspecs, reserves } = await guard.stagingExclusions(dir);
  expect(pathspecs.some((spec) => spec.endsWith('[Bb]ot-reviews.json') || spec.endsWith('[b]ot-reviews.json'))).toBe(true);
  expect(reserves(path.join(dir, 'bot-reviews.json'))).toBe(true);
});
