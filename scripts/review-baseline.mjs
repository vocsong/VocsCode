#!/usr/bin/env node
/**
 * How bot jobs perform without background review: the numbers later reviews are compared with.
 * It reads saved bot jobs, their sessions and GitHub, and prints totals only. It never writes to the profile.
 *
 *   node scripts/review-baseline.mjs --profile <userData folder> --project <project folder> --repo <owner/name>
 *        [--until <ISO time>] [--save <facts.json>] [--json]
 *   node scripts/review-baseline.mjs --facts <facts.json> [--json]     the same numbers again, without profile or GitHub
 *
 * A saved facts file holds times, counts and pull request numbers. It holds no titles, briefs, messages or names.
 * What cannot be read is unknown: it leaves the sample and is counted beside it, and it never becomes zero.
 */
import { execFile } from 'node:child_process';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const MAX_LISTED = 1000;
/** Pull requests read from GitHub at once. */
const AT_ONCE = 6;
const time = (iso) => iso ? Date.parse(iso) : null;
const folder = (value) => path.resolve(value).replaceAll('\\', '/').toLowerCase();
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** The parts of a transcript that are counted. `null` when it is missing or damaged. A later line replaces an earlier one with the same id. */
async function readTranscript(profile, id, until) {
  if (!/^[\w-]+$/.test(id)) return null;
  const items = new Map();
  try {
    const lines = createInterface({ input: createReadStream(path.join(profile, 'sessions', id, 'transcript.jsonl')), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const item = JSON.parse(line);
      if (typeof item.ts !== 'number') return null;
      if (item.ts > until) continue;
      if (item.kind === 'turn') {
        const priced = typeof item.costUsd === 'number' && (item.costUsd > 0 || item.coverage?.cost === true);
        items.set(item.id, { kind: 'turn', ms: item.durationMs ?? null, usd: priced ? item.costUsd : null });
      } else if (item.kind === 'user' && !item.origin && item.bot?.kind !== 'brief') {
        items.set(item.id, { kind: 'message', at: item.ts, by: item.bot ? 'bot' : 'you' });
      } else if (item.kind === 'approval') {
        items.set(item.id, { kind: item.request?.kind === 'question' ? 'question' : 'permission' });
      } else if (item.kind === 'info' && item.mergeRequest) {
        items.set(item.id, { kind: 'mergeCard', url: item.mergeRequest.url });
      }
    }
  } catch {
    return null;
  }
  return [...items.values()];
}

/** What the profile says about the jobs of one project. */
export async function readProfile({ profile, project, repo, until }) {
  const state = readJson(path.join(profile, 'bots.json'));
  if (state.version !== 2 || !Array.isArray(state.jobs)) throw new Error('bots.json is in a format this script cannot read');
  const root = folder(project);
  const prefix = `https://github.com/${repo}/pull/`.toLowerCase();
  const saved = state.jobs.filter((job) => folder(job.projectRoot) === root && job.createdAt <= until)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const botIds = new Set(saved.map((job) => job.botId));

  let chats = null;
  try {
    const sessions = readJson(path.join(profile, 'sessions.json'));
    const list = Array.isArray(sessions) ? sessions : sessions.sessions;
    const ids = list.filter((entry) => entry.bot?.role === 'chat' && botIds.has(entry.bot.botId)).map((entry) => entry.id);
    const read = await Promise.all(ids.map((id) => readTranscript(profile, id, until)));
    if (read.every(Boolean)) chats = read.flat();
  } catch { /* stays unknown */ }

  const jobs = [];
  for (const job of saved) {
    const read = await Promise.all(job.sessionIds.map((id) => readTranscript(profile, id, until)));
    const items = read.length && read.every(Boolean) ? read.flat() : null;
    const of = (kind) => items?.filter((item) => item.kind === kind);
    const turns = of('turn');
    const sum = (key) => turns?.length && turns.every((turn) => turn[key] !== null) ? turns.reduce((total, turn) => total + turn[key], 0) : null;
    const ended = job.ended && job.ended.at <= until ? job.ended : null;
    const url = job.pr?.url?.toLowerCase();
    jobs.push({
      createdAt: job.createdAt,
      endedAt: ended?.at ?? null,
      outcome: ended?.outcome ?? 'open',
      pr: url?.startsWith(prefix) ? job.pr.number : null,
      mergedBy: job.mergedBy ?? null,
      turnedDown: job.sentBack ?? null,
      workedMs: sum('ms'),
      usd: sum('usd'),
      messages: of('message')?.map(({ at, by }) => ({ at, by })) ?? null,
      questions: of('question')?.length ?? null,
      permissions: of('permission')?.length ?? null,
      mergeCards: url && chats ? chats.filter((item) => item.kind === 'mergeCard' && item.url?.toLowerCase() === url).length : null
    });
  }
  return { version: 1, until, jobs, chatQuestions: chats ? chats.filter((item) => item.kind === 'question').length : null };
}

const run = promisify(execFile);
const gh = async (args) => JSON.parse((await run('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true })).stdout);

/** The commits whose lines `sha` changed or removed, tests and documents aside. Lines a fix only adds point at nobody. */
export async function replacedBy(project, sha) {
  const git = async (...args) => (await run('git', ['-C', project, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true })).stdout;
  const parent = `${sha}^`;
  const diff = await git('-c', 'core.quotePath=false', 'diff', '--unified=0', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', parent, sha, '--', '.', ':(exclude,glob)**/tests/**', ':(exclude,glob)**/*.md');
  const files = new Map();
  let ranges;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) ranges = undefined;
    const file = !ranges && /^--- a\/(.+?)\t?$/.exec(line);
    if (file) files.set(file[1], ranges = []);
    const hunk = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (ranges && hunk && hunk[2] !== '0') ranges.push('-L', `${hunk[1]},+${hunk[2] ?? 1}`);
  }
  const blamed = await Promise.all([...files].filter(([, lines]) => lines.length).map(([file, lines]) => git('blame', '-w', '-l', '-s', ...lines, parent, '--', file)));
  return [...new Set(blamed.flatMap((text) => text.split('\n').filter(Boolean).map((line) => /^\^?([0-9a-f]{39,40})/.exec(line)?.[1] ?? '')))].filter(Boolean).sort((a, b) => a < b ? -1 : 1);
}

/** `read` runs one `gh` command and returns its JSON; `replaced` is `replacedBy` for the project. A pull request GitHub cannot return stays null. */
export async function readGithub(facts, repo, { replaced, read = gh }) {
  const numbers = [...new Set(facts.jobs.map((job) => job.pr).filter((pr) => pr !== null))];
  const prs = Object.fromEntries(numbers.map((number) => [number, null]));
  const readPr = async (number) => {
    try {
      const pr = await read(['api', `repos/${repo}/pulls/${number}`]);
      const createdAt = time(pr.created_at);
      const mergedAt = time(pr.merged_at);
      const merged = mergedAt !== null && mergedAt <= facts.until;
      prs[number] = { createdAt, mergedAt: merged ? mergedAt : null, commits: pr.commits ?? null, sha: merged ? pr.merge_commit_sha : null, runs: null };
      const pages = await read(['api', '--paginate', '--slurp', `repos/${repo}/actions/workflows/ci.yml/runs?event=pull_request&per_page=100&branch=${encodeURIComponent(pr.head.ref)}`]);
      const last = merged ? mergedAt : facts.until;
      prs[number].runs = pages.flatMap((page) => page.workflow_runs)
        .filter((entry) => time(entry.created_at) >= createdAt && time(entry.created_at) <= last)
        .map((entry) => ({ sha: entry.head_sha, attempts: entry.run_attempt, result: entry.conclusion ?? 'unfinished' }));
    } catch { /* what was read stays, the rest is unknown */ }
  };
  const waiting = [...numbers];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let number = waiting.shift(); number !== undefined; number = waiting.shift()) await readPr(number);
  }));
  let fixes = null;
  const first = Math.min(...Object.values(prs).map((pr) => pr?.mergedAt ?? Infinity));
  if (Number.isFinite(first)) {
    try {
      const day = new Date(first).toISOString().slice(0, 10);
      const list = await read(['pr', 'list', '-R', repo, '--state', 'merged', '--search', `merged:>=${day}`, '--limit', String(MAX_LISTED), '--json', 'number,title,mergedAt,mergeCommit']);
      if (list.length < MAX_LISTED) {
        const later = list.filter((pr) => /^(?:fix|revert)\b/i.test(pr.title) && time(pr.mergedAt) <= facts.until).sort((a, b) => a.number - b.number);
        fixes = await Promise.all(later.map(async (pr) => ({ number: pr.number, mergedAt: time(pr.mergedAt), replaced: await replaced(pr.mergeCommit.oid) })));
      }
    } catch { /* unknown */ }
  }
  return { ...facts, prs, fixes };
}

/** Median and nearest-rank 95th percentile of the known values. */
export function sample(values) {
  const known = values.filter((value) => typeof value === 'number').sort((a, b) => a - b);
  const n = known.length;
  const base = { n, unknown: values.length - n };
  if (!n) return { ...base, median: null, p95: null, total: null };
  return { ...base, median: (known[Math.floor((n - 1) / 2)] + known[Math.ceil((n - 1) / 2)]) / 2, p95: known[Math.ceil(n * 0.95) - 1], total: known.reduce((a, b) => a + b, 0) };
}

/** How many of the known answers are yes. */
function share(values) {
  const known = values.filter((value) => typeof value === 'boolean');
  return { n: known.length, unknown: values.length - known.length, yes: known.length ? known.filter(Boolean).length : null };
}

/** Pure: the same facts give the same result. Everything but `jobs` is about jobs whose pull request was merged. */
export function summarize(facts) {
  const outcomes = {};
  for (const { outcome } of facts.jobs) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  const landed = facts.jobs.filter((job) => job.outcome === 'landed' && job.pr !== null).map((job) => ({ ...job, github: facts.prs[job.pr] }));
  const each = (read) => landed.map((job) => read(job) ?? null);
  const span = (from, to) => typeof from === 'number' && typeof to === 'number' && to >= from ? to - from : null;
  const messages = (test) => each((job) => job.messages?.filter((message) => test(message, job)).length);
  const afterOpen = each((job) => {
    const { createdAt, mergedAt } = job.github ?? {};
    return job.messages && createdAt && mergedAt ? job.messages.filter(({ at }) => at > createdAt && at <= mergedAt).length : null;
  });
  const runs = each((job) => job.github?.runs?.reduce((total, run) => total + run.attempts, 0));
  const fixed = each((job) => {
    const { mergedAt, sha } = job.github ?? {};
    if (!facts.fixes || !mergedAt) return null;
    return facts.fixes.some((fix) => fix.number !== job.pr && fix.mergedAt > mergedAt && fix.replaced.includes(sha));
  });
  return {
    until: new Date(facts.until).toISOString(),
    jobs: { n: facts.jobs.length, outcomes: Object.fromEntries(Object.entries(outcomes).sort(([a], [b]) => a < b ? -1 : 1)), merged: landed.length },
    ms: {
      startToEnd: sample(each((job) => span(job.createdAt, job.endedAt))),
      startToPr: sample(each((job) => span(job.createdAt, job.github?.createdAt))),
      prToMerge: sample(each((job) => span(job.github?.createdAt, job.github?.mergedAt))),
      worked: sample(each((job) => job.workedMs)),
      watchedAfterMerge: sample(each((job) => span(job.github?.mergedAt, facts.until)))
    },
    counts: {
      commits: sample(each((job) => job.github?.commits)),
      ciRuns: sample(runs),
      ciCommits: sample(each((job) => job.github?.runs && new Set(job.github.runs.map((run) => run.sha)).size)),
      messagesFromBot: sample(messages(({ by }) => by === 'bot')),
      messagesFromYou: sample(messages(({ by }) => by === 'you')),
      messagesAfterPr: sample(afterOpen),
      mergeTurnedDown: sample(each((job) => job.turnedDown)),
      questionsInJob: sample(each((job) => job.questions)),
      permissionsInJob: sample(each((job) => job.permissions)),
      mergeCards: sample(each((job) => job.mergeCards))
    },
    shares: {
      sentBackAfterPr: share(afterOpen.map((count) => count === null ? null : count > 0)),
      ciFailedOrRepeated: share(each((job) => job.github?.runs?.some((run) => ['failure', 'timed_out'].includes(run.result) || run.attempts > 1))),
      mergedByYou: share(each((job) => job.mergedBy && job.mergedBy === 'you')),
      laterFixReplacedLines: share(fixed)
    },
    usd: sample(each((job) => job.usd)),
    chatQuestions: facts.chatQuestions,
    notRecorded: ['time to the first useful finding', 'wrong blocks', 'repairs that worked', 'duplicate and stale reviews', 'doubled or lost deliveries', 'questions asked in plain text', 'defects nobody has fixed yet, or fixed only by adding lines']
  };
}

const LABELS = [
  ['ms.startToEnd', 'Job created to ended'], ['ms.startToPr', 'Job created to pull request'], ['ms.prToMerge', 'Pull request to merge'],
  ['ms.worked', 'Time the job was in a turn'], ['counts.commits', 'Commits in the pull request'], ['counts.ciRuns', 'CI runs, repeats included'],
  ['counts.ciCommits', 'Commits CI ran on'], ['counts.messagesFromBot', 'Follow-ups from the bot'], ['counts.messagesFromYou', 'Messages typed by the user in the job'],
  ['counts.messagesAfterPr', 'Messages between pull request and merge'], ['counts.mergeTurnedDown', 'Merge requests turned down'],
  ['counts.questionsInJob', 'Question cards in the job'], ['counts.permissionsInJob', 'Permission cards in the job'], ['counts.mergeCards', 'Merge cards in the bot chat'],
  ['usd', 'Reported model cost'], ['shares.sentBackAfterPr', 'Jobs with a message after the pull request opened'], ['shares.ciFailedOrRepeated', 'Jobs with a failed or repeated CI run'],
  ['shares.mergedByYou', 'Merges the user confirmed'], ['shares.laterFixReplacedLines', 'Changes with lines a later fix replaced'], ['ms.watchedAfterMerge', 'Time watched after the merge']
];

export function format(result) {
  const show = (key, value) => {
    if (value === null) return 'unknown';
    if (key.startsWith('ms.')) return value < 3_600_000 ? `${(value / 60_000).toFixed(0)} min` : `${(value / 3_600_000).toFixed(1)} h`;
    return key === 'usd' ? `$${value.toFixed(2)}` : String(value);
  };
  const rows = LABELS.map(([key, label]) => {
    const data = key.split('.').reduce((value, part) => value[part], result);
    const cells = key.startsWith('shares.') ? [data.yes === null ? 'unknown' : `${data.yes} of ${data.n}`, '', ''] : [show(key, data.median), show(key, data.p95), key.startsWith('ms.') ? '' : show(key, data.total)];
    return `| ${[label, ...cells, data.n, data.unknown].join(' | ')} |`;
  });
  return [
    `Jobs created until ${result.until}: ${result.jobs.n} (${Object.entries(result.jobs.outcomes).map(([name, count]) => `${name} ${count}`).join(', ')}).`,
    `The table covers the ${result.jobs.merged} that landed with a pull request.`, '',
    '| Measure | Median | 95th percentile | Total | Sample | Unknown |', '| --- | --- | --- | --- | --- | --- |', ...rows, '',
    `Question cards in the bots' chats, not tied to a job: ${result.chatQuestions ?? 'unknown'}.`,
    `Not recorded, so unknown: ${result.notRecorded.join('; ')}.`, ''
  ].join('\n');
}

async function main() {
  const { values } = parseArgs({ options: { profile: { type: 'string' }, project: { type: 'string' }, repo: { type: 'string' }, until: { type: 'string' }, facts: { type: 'string' }, save: { type: 'string' }, json: { type: 'boolean' } } });
  let facts;
  if (values.facts) facts = readJson(values.facts);
  else {
    const { profile, project, repo } = values;
    if (!profile || !project || !repo) throw new Error('give --profile, --project and --repo, or --facts');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('--repo is owner/name');
    if (values.save && `${folder(values.save)}/`.startsWith(`${folder(profile)}/`)) throw new Error('--save must be outside the profile, which is only read');
    const until = values.until ? Date.parse(values.until) : Date.now();
    if (Number.isNaN(until)) throw new Error('--until is not a time');
    facts = await readGithub(await readProfile({ profile, project, repo, until }), repo, { replaced: (sha) => replacedBy(project, sha) });
    if (values.save) writeFileSync(values.save, `${JSON.stringify(facts, null, 2)}\n`);
  }
  if (facts.version !== 1) throw new Error('the facts file is in a format this script cannot read');
  const result = summarize(facts);
  process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : format(result));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`review-baseline: ${error.message}`);
    process.exitCode = 1;
  });
}
