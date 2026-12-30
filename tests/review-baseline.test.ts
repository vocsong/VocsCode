import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { format, readGithub, readProfile, replacedBy, sample, summarize } from '../scripts/review-baseline.mjs';

const MIN = 60_000;
const T0 = Date.UTC(2030, 0, 1);
const at = (minutes: number) => T0 + minutes * MIN;
const iso = (minutes: number) => new Date(at(minutes)).toISOString();
const repo = 'acme/app';
const url = (pr: number) => `https://github.com/${repo}/pull/${pr}`;
const project = path.join(tmpdir(), 'acme-app');
let profile: string;

const save = (file: string, value: unknown) => writeFileSync(path.join(profile, file), JSON.stringify(value));
function transcript(id: string, items: unknown[], tail = '') {
  mkdirSync(path.join(profile, 'sessions', id), { recursive: true });
  writeFileSync(path.join(profile, 'sessions', id, 'transcript.jsonl'), items.map((item) => `${JSON.stringify(item)}\n`).join('') + tail);
}
const job = (id: string, start: number, more: object = {}) => ({
  id, botId: 'bot', title: 'SECRET title', brief: 'SECRET brief', projectRoot: project, createdAt: at(start), sessionIds: [`s-${id}`], sentBack: 0, ...more
});
const landed = (pr: number, end: number, more: object = {}) => ({ pr: { url: url(pr), number: pr }, ended: { outcome: 'landed', summary: 'SECRET', at: at(end) }, mergedBy: 'bot', ...more });
const turn = (id: string, minute: number, ms: number, usd?: number) => ({ id, kind: 'turn', ts: at(minute), status: 'completed', durationMs: ms, costUsd: usd });
const user = (id: string, minute: number, kind?: string) => ({ id, kind: 'user', ts: at(minute), text: 'SECRET words', ...(kind ? { bot: { name: 'SECRET bot', kind } } : {}) });

beforeEach(() => {
  profile = mkdtempSync(path.join(tmpdir(), 'review-baseline-'));
  save('bots.json', { version: 2, jobs: [
    job('b', 10, landed(2, 200, { mergedBy: 'you', sentBack: 1 })),
    job('a', 0, landed(1, 100)),
    job('open', 20),
    job('late', 900),
    job('other', 0, { ...landed(9, 50), projectRoot: path.join(tmpdir(), 'elsewhere') })
  ] });
  save('sessions.json', [{ id: 'chat', bot: { botId: 'bot', role: 'chat' } }, { id: 'stranger', bot: { botId: 'else', role: 'chat' } }]);
  transcript('chat', [
    { id: 'card', kind: 'info', ts: at(90), level: 'info', text: 'SECRET', mergeRequest: { url: url(1) } },
    { id: 'q', kind: 'approval', ts: at(5), request: { kind: 'question' } }
  ]);
  transcript('s-a', [
    user('1', 0, 'brief'), turn('t', 5, 999 * MIN, 9), turn('t', 5, 10 * MIN, 1), user('2', 40, 'message'), user('3', 50),
    { id: 'p', kind: 'approval', ts: at(51), request: { kind: 'command' } }, turn('u', 60, 20 * MIN, 2)
  ]);
  transcript('s-b', [user('1', 10, 'brief'), turn('t', 30, 5 * MIN, 0)]);
  transcript('s-open', []);
});
afterEach(() => { rmSync(profile, { recursive: true, force: true }); });

const pulls: Record<number, object> = {
  1: { created_at: iso(30), merged_at: iso(100), commits: 3, merge_commit_sha: 'a'.repeat(40), head: { ref: 'job/a' } },
  2: { created_at: iso(60), merged_at: iso(200), commits: 1, merge_commit_sha: 'b'.repeat(40), head: { ref: 'job/b' } }
};
const runs = [
  { created_at: iso(1), head_sha: 'old', run_attempt: 1, conclusion: 'success' },
  { created_at: iso(61), head_sha: 'x', run_attempt: 2, conclusion: 'success' },
  { created_at: iso(70), head_sha: 'x', run_attempt: 1, conclusion: 'cancelled' },
  { created_at: iso(80), head_sha: 'y', run_attempt: 1, conclusion: 'success' },
  { created_at: iso(300), head_sha: 'z', run_attempt: 1, conclusion: 'success' }
];
const merged = [
  { number: 5, title: 'fix: SECRET', mergeCommit: { oid: 'fix-a' }, mergedAt: iso(150) },
  { number: 6, title: 'feat: more', mergeCommit: { oid: 'more-b' }, mergedAt: iso(250) },
  { number: 7, title: 'fix: too late', mergeCommit: { oid: 'fix-b' }, mergedAt: iso(901) }
];
const github = async (args: string[]): Promise<unknown> => {
  if (args[0] === 'pr') return merged;
  const pull = /pulls\/(\d+)$/.exec(args[1] ?? '');
  return pull ? pulls[Number(pull[1])] : [{ workflow_runs: runs }];
};
const replaced = async (sha: string) => [(sha.endsWith('a') ? 'a' : 'b').repeat(40)];
const read = (until = at(800)) => readProfile({ profile, project, repo, until });

describe('review baseline', () => {
  it('counts the jobs of one project until the cut-off', async () => {
    const result = summarize(await readGithub(await read(), repo, { read: github, replaced }));
    expect(result.jobs).toEqual({ n: 3, outcomes: { landed: 2, open: 1 }, merged: 2 });
    expect(result.ms.startToEnd).toEqual({ n: 2, unknown: 0, median: 145 * MIN, p95: 190 * MIN, total: 290 * MIN });
    expect(result.ms.worked.total).toBe(35 * MIN);
    expect(result.ms.prToMerge.median).toBe(105 * MIN);
    expect(result.counts.commits.total).toBe(4);
    // PR 1: attempts 2 + 1 + 1 on two commits. PR 2: the same runs, all inside its window too.
    expect(result.counts.ciRuns).toMatchObject({ n: 2, total: 8 });
    expect(result.counts.ciCommits.total).toBe(4);
    expect(result.counts.messagesFromBot.total).toBe(1);
    expect(result.counts.messagesFromYou.total).toBe(1);
    expect(result.shares.sentBackAfterPr).toEqual({ n: 2, unknown: 0, yes: 1 });
    expect(result.counts.mergeTurnedDown.total).toBe(1);
    expect(result.counts.permissionsInJob.total).toBe(1);
    expect(result.counts.questionsInJob).toMatchObject({ n: 2, total: 0 });
    expect(result.counts.mergeCards.total).toBe(1);
    expect(result.chatQuestions).toBe(1);
    expect(result.shares.mergedByYou.yes).toBe(1);
    // A later feature that replaces lines isn't a fix, and the fix after the cut-off isn't known yet.
    expect(result.shares.laterFixReplacedLines).toEqual({ n: 2, unknown: 0, yes: 1 });
  });

  it('treats a cost of zero without a measurement as unknown', async () => {
    const result = summarize(await readGithub(await read(), repo, { read: github, replaced }));
    expect(result.usd).toEqual({ n: 1, unknown: 1, median: 3, p95: 3, total: 3 });
  });

  it('keeps missing and damaged transcripts unknown', async () => {
    transcript('s-b', [turn('t', 30, 5 * MIN, 1)], '{"id":"cut');
    rmSync(path.join(profile, 'sessions', 's-a'), { recursive: true });
    rmSync(path.join(profile, 'sessions', 'chat'), { recursive: true });
    const result = summarize(await readGithub(await read(), repo, { read: github, replaced }));
    const none = { n: 0, unknown: 2, median: null, p95: null, total: null };
    expect([result.ms.worked, result.counts.messagesFromBot, result.counts.questionsInJob, result.counts.mergeCards]).toEqual([none, none, none, none]);
    expect(result.shares.sentBackAfterPr).toEqual({ n: 0, unknown: 2, yes: null });
    expect(result.chatQuestions).toBeNull();
    expect(format(result)).toContain('| Time the job was in a turn | unknown | unknown |  | 0 | 2 |');
  });

  it('keeps what GitHub does not answer unknown', async () => {
    const result = summarize(await readGithub(await read(), repo, { replaced, read: async (args) => {
      if (args[0] === 'pr' || args[1]?.endsWith('/pulls/2') || args.includes('--paginate')) throw new Error('offline');
      return github(args);
    } }));
    expect(result.counts.commits).toMatchObject({ n: 1, unknown: 1, total: 3 });
    expect(result.counts.ciRuns).toMatchObject({ n: 0, unknown: 2, total: null });
    expect(result.shares.laterFixReplacedLines).toEqual({ n: 0, unknown: 2, yes: null });
    expect(result.ms.startToEnd.n).toBe(2);
  });

  it('refuses a job file it does not know', async () => {
    save('bots.json', { version: 3, jobs: [] });
    await expect(read()).rejects.toThrow('format');
  });

  it('gives the same output for the same facts, keeps no text, and leaves the profile alone', async () => {
    const before = readdirSync(profile, { recursive: true }).map(String).sort();
    const facts = await readGithub(await read(), repo, { read: github, replaced });
    expect(await readGithub(await read(), repo, { read: github, replaced })).toEqual(facts);
    expect(readdirSync(profile, { recursive: true }).map(String).sort()).toEqual(before);
    const text = JSON.stringify(facts);
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('acme');
    const file = path.join(profile, 'facts.json');
    writeFileSync(file, text);
    const print = () => execFileSync(process.execPath, ['scripts/review-baseline.mjs', '--facts', file], { encoding: 'utf8' });
    expect(print()).toBe(format(summarize(facts)));
    expect(print()).toBe(print());
  });

  it('will not save into the profile', () => {
    const target = path.join(profile, 'facts.json');
    expect(() => execFileSync(process.execPath, ['scripts/review-baseline.mjs', '--profile', profile, '--project', project, '--repo', repo, '--save', target], { stdio: 'pipe' })).toThrow('outside the profile');
    expect(() => readFileSync(target)).toThrow('ENOENT');
  });

  it('takes the middle and the nearest-rank 95th percentile of what is known', () => {
    expect(sample([4, null, 1, 3, 2])).toEqual({ n: 4, unknown: 1, median: 2.5, p95: 4, total: 10 });
    expect(sample(Array.from({ length: 40 }, (_, index) => index + 1)).p95).toBe(38);
  });

  it('finds whose lines a fix replaced, and ignores tests, documents and added lines', async () => {
    const git = (...args: string[]) => execFileSync('git', ['-C', profile, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8' }).trim();
    const commit = (files: Record<string, string>) => {
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(profile, 'repo', file)), { recursive: true });
        writeFileSync(path.join(profile, 'repo', file), text);
      }
      git('add', 'repo');
      git('commit', '-qm', 'x');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    commit({ 'src/a.js': 'one\ntwo\nthree\n' });
    const wrong = commit({ 'src/a.js': 'one\nTWO\nthree\n' });
    commit({ 'tests/a.js': 'test\n', 'note.md': 'note\n', 'src/b.js': 'b\n' });
    const fix = commit({ 'src/a.js': 'one\n2\nthree\n', 'tests/a.js': 'better\n', 'note.md': 'more\n', 'src/b.js': 'b\nadded\n' });
    expect(await replacedBy(profile, fix)).toEqual([wrong]);
    await expect(replacedBy(profile, 'f'.repeat(40))).rejects.toThrow();
  });
});
