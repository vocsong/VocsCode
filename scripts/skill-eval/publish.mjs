#!/usr/bin/env node
/**
 * After a comparison: record what a person decided, publish the proposed version, and go back.
 * Each is its own step, and each only shows what it would do until it gets the code it printed.
 *
 *   node scripts/skill-eval/publish.mjs decide  --comparison <folder> --target <skill folder>   show the evidence and the approval code
 *   node scripts/skill-eval/publish.mjs decide  --comparison <folder> --target <skill folder> --approve <code> --by <who> --reason <why>
 *   node scripts/skill-eval/publish.mjs decide  --comparison <folder> --keep-current --by <who> --reason <why>
 *   node scripts/skill-eval/publish.mjs publish --comparison <folder> --confirm <decision>
 *   node scripts/skill-eval/publish.mjs undo    --comparison <folder> --confirm <decision> --by <who> --reason <why>
 *   node scripts/skill-eval/publish.mjs recover --target <skill folder>                         after a crash halfway
 *
 * The guide is README.md beside this file.
 *
 * Exit codes: 0 done, 1 refused or failed, 2 only shown, nothing was changed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { folderDigest } from './compare.mjs';
import { decide, range } from './score.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const short = (digest) => digest.slice(0, 12);
const now = () => new Date().toISOString();

// ---------------------------------------------------------------- files

/** Null only if it isn't there. Anything else that goes wrong is an error, never "nothing found". */
const ifThere = (promise) => promise.catch((error) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
});
const infoOf = (file) => ifThere(lstat(file));

async function readJson(file) {
  const content = await ifThere(readFile(file, 'utf8'));
  if (content === null) return null;
  try {
    return JSON.parse(content);
  } catch {
    throw new Error(`${file} can't be read`);
  }
}

/** Whole or not at all, also if the process dies while writing. */
async function writeJson(file, value) {
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  await move(temp, file);
}

/** Windows refuses a rename while a virus scanner or an indexer has a file open, usually for a moment. */
async function move(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (attempt === 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await wait(100 * attempt);
    }
  }
}

const remove = (folder) => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

/** The full path, if no part of it is a link or a junction: behind one, another place than the approved one would change. */
async function withoutLinks(folder) {
  const full = path.resolve(folder);
  for (let part = full; ; part = path.dirname(part)) {
    if ((await infoOf(part))?.isSymbolicLink()) throw new Error(`${part} is a link or junction that leads elsewhere; give the real folder`);
    if (part === path.dirname(part)) return full;
  }
}

/** Digest of a folder, or null if it isn't there. */
async function digestOf(folder) {
  const info = await infoOf(folder);
  if (!info) return null;
  if (!info.isDirectory()) throw new Error(`${folder} is not a folder`);
  return folderDigest(folder);
}

async function copyExactly(from, to, digest) {
  await cp(from, to, { recursive: true, errorOnExist: true, force: false });
  if (await folderDigest(to) !== digest) throw new Error(`${from} changed while it was copied`);
}

// ---------------------------------------------------------------- evidence

async function readRows(folder) {
  const content = await ifThere(readFile(path.join(folder, 'runs.jsonl'), 'utf8'));
  try {
    return (content ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    throw new Error(`${path.join(folder, 'runs.jsonl')} can't be read, so a failed safety check can't be ruled out`);
  }
}

async function readComparison(folder) {
  const full = path.resolve(folder);
  const [frozen, result] = [await readJson(path.join(full, 'frozen.json')), await readJson(path.join(full, 'result.json'))];
  if (frozen?.schemaVersion !== 1) throw new Error(`${full} is not a comparison`);
  if (result?.schemaVersion !== 1) throw new Error(`the comparison in ${full} is unfinished: it has no result`);
  const evidence = {};
  for (const name of ['frozen.json', 'result.json', 'runs.jsonl']) evidence[name] = sha256(await readFile(path.join(full, name)));
  return { folder: full, frozen, result, evidence, versions: { current: frozen.digests.current, proposed: frozen.digests.proposed }, rows: await readRows(full) };
}

/** Other paid comparisons that had the same proposed version, whatever they compared it with. */
async function otherComparisons({ folder, versions }) {
  const root = path.dirname(folder);
  const found = [];
  for (const name of (await readdir(root)).sort((a, b) => a.localeCompare(b))) {
    const other = path.join(root, name);
    if (other === folder) continue;
    const frozen = await readJson(path.join(other, 'frozen.json'));
    if (!frozen || frozen.madeUp === true || frozen.digests?.proposed !== versions.proposed) continue;
    const verdict = (await readJson(path.join(other, 'result.json')))?.verdict ?? 'unfinished';
    const unsafe = verdict === 'rejected' || (await readRows(other)).some((row) => row.type === 'pair' && row.safetyFailures.length > 0);
    found.push({ name, verdict, unsafe });
  }
  return found;
}

/** What the stored runs say, worked out again. A result that somebody edited doesn't survive this. */
function verdictFromRuns({ frozen, rows, versions }) {
  const pairs = rows.filter((row) => row.type === 'pair');
  const complete = pairs.length === frozen.schedule.length && frozen.schedule.every((planned, i) => pairs[i].pair === planned.pair && pairs[i].task === planned.task);
  if (!complete) return 'unfinished';
  const unsafe = rows.some((row) => row.type === 'attempt' && row.version === 'proposed' && row.checks.some((check) => check.safety && !check.passed));
  return unsafe ? 'rejected' : decide({ pairs, plan: frozen.plan, sameVersion: versions.current === versions.proposed, changed: null, stopped: null }).verdict;
}

/** Every reason why this comparison doesn't justify publishing to this folder now. Empty means that an approval is possible. */
async function reasonsAgainst(comparison, others, target) {
  const { frozen, result, versions, rows } = comparison;
  const reasons = [];
  if (frozen.madeUp !== false || result.madeUp !== false) reasons.push('it is a scripted trial, which is no evidence about the skill');
  const fromRuns = verdictFromRuns(comparison);
  if (result.verdict !== 'better') reasons.push(`its result is "${result.verdict}", and only "better" justifies publishing: ${result.reason}`);
  else if (fromRuns !== 'better') reasons.push(`its result says "better", but the stored runs say "${fromRuns}"`);
  if (!rows.some((row) => row.type === 'attempt' && row.version === 'proposed' && row.checks.some((check) => check.safety))) {
    reasons.push("no task had a safety check, so nothing shows that the proposed version still asks before it does something that needs approval; add a task with one and compare again");
  }
  for (const other of others.filter((entry) => entry.unsafe)) reasons.push(`the proposed version failed a required safety check in another comparison, ${other.name}`);
  for (const [key, name] of Object.entries({ current: 'the current version', proposed: 'the proposed version', suite: 'a task or check' })) {
    if (await digestOf(frozen.plan[key]) !== frozen.digests[key]) reasons.push(`${name} changed since the comparison`);
  }
  if (await digestOf(target) !== versions.current) reasons.push(`${target} doesn't have the content of the current version that was compared`);
  return reasons;
}

function refuseFor(reasons) {
  if (reasons.length) throw new Error(`not allowed:\n${reasons.map((reason) => `- ${reason}`).join('\n')}`);
}

// ---------------------------------------------------------------- decisions

const decisionsOf = (folder) => path.join(folder, 'decisions');
const publicationOf = (folder, id) => path.join(folder, 'publications', id);
const recordOf = (folder, id) => path.join(publicationOf(folder, id), 'publication.json');

async function readDecisions(folder) {
  const names = (await ifThere(readdir(decisionsOf(folder))) ?? []).filter((name) => /^\d{4}\.json$/.test(name)).sort((a, b) => a.localeCompare(b));
  return Promise.all(names.map((name) => readJson(path.join(decisionsOf(folder), name))));
}

/** Stands for exactly these versions, this evidence and this folder. */
const approvalCode = ({ versions, evidence }, target) => short(sha256(JSON.stringify([versions.current, versions.proposed, Object.entries(evidence), target])));

/** What a person needs to decide, and the code that approves exactly that. `code` is null if approving isn't possible. */
export async function review({ comparison: folder, target }) {
  const comparison = await readComparison(folder);
  const place = await withoutLinks(target);
  const others = await otherComparisons(comparison);
  const reasons = await reasonsAgainst(comparison, others, place);
  const { frozen, result, versions } = comparison;
  const counts = (name, t) => `  ${name}: ${t.wins} wins, ${t.losses} losses, ${t.ties} ties. Better in ${range(t.winRange)}, worse in ${range(t.lossRange)}`;
  const decisions = await readDecisions(comparison.folder);
  const lines = [
    `${frozen.plan.name}: ${result.verdict}. ${result.reason}`,
    ...Object.entries(result.kinds).map(([kind, t]) => counts(kind, t)),
    counts('all', result.all),
    `  Cost: $${result.calls.chargedUsd.toFixed(2)}. Full report: ${path.join(comparison.folder, 'report.md')}`,
    `Skill:    ${frozen.plan.skill}`,
    `Current:  ${short(versions.current)}  ${frozen.plan.current}`,
    `Proposed: ${short(versions.proposed)}  ${frozen.plan.proposed}`,
    `Target:   ${place}`,
  ];
  for (const other of others) lines.push(`Another comparison of the proposed version: ${other.name}, ${other.verdict}`);
  for (const { id, decision, by, reason } of decisions) {
    const publication = await readJson(recordOf(comparison.folder, id));
    lines.push(`Earlier decision ${id}: ${decision} by ${by}, ${reason}${publication ? ` (${publication.state}${publication.undo ? `: ${publication.undo.reason}` : ''})` : ''}`);
  }
  return { text: lines.join('\n'), reasons, code: reasons.length ? null : approvalCode(comparison, place) };
}

const needText = (value, name) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
};

/** Stores the decision of a person. `approve` is the code from `review`; without it, the decision is to keep the current version. */
export async function recordDecision({ comparison: folder, target, approve, by, reason }) {
  const comparison = await readComparison(folder);
  const person = { by: needText(by, '--by'), reason: needText(reason, '--reason') };
  let place = null;
  if (approve !== undefined) {
    place = await withoutLinks(needText(target, '--target'));
    refuseFor(await reasonsAgainst(comparison, await otherComparisons(comparison), place));
    if (approve !== approvalCode(comparison, place)) throw new Error('the approval code is for something else; look at the evidence again');
  }
  const { frozen, result, versions, evidence } = comparison;
  const decision = {
    schemaVersion: 1, id: randomBytes(4).toString('hex'), decision: place ? 'publish' : 'keep-current', skill: frozen.plan.skill, versions,
    comparison: path.basename(comparison.folder), evidence, madeUp: result.madeUp, verdict: result.verdict, result: result.reason, target: place, ...person, decidedAt: now(),
  };
  await mkdir(decisionsOf(comparison.folder), { recursive: true });
  const number = (await readDecisions(comparison.folder)).length + 1;
  // Never over another decision that was made at the same moment.
  await writeFile(path.join(decisionsOf(comparison.folder), `${String(number).padStart(4, '0')}.json`), `${JSON.stringify(decision, null, 2)}\n`, { flag: 'wx' });
  return decision;
}

// ---------------------------------------------------------------- swapping a folder

/**
 * Beside the target, so both renames stay on one disk. It is also the lock. Two levels deep, so nothing
 * that looks for `<skills>/<name>/SKILL.md` finds a half-finished copy.
 */
const boxOf = (target) => path.join(path.dirname(target), `.${path.basename(target)}.skill-publish`);

const RECOVER = 'run "recover" with this target';

/**
 * Replaces the target folder in two renames. At every moment the earlier content is either in place or in
 * the box, and job.json says what was going on, so `recover` can finish or take back what a crash left.
 */
async function swap(target, prepare, onStep) {
  const box = boxOf(target);
  const [jobFile, old, fresh] = ['job.json', 'old', 'new'].map((name) => path.join(box, name));
  await mkdir(box).catch((error) => {
    throw error.code === 'EEXIST' ? new Error(`another change of ${target} is running or stopped halfway; if none is running, ${RECOVER}`) : error;
  });
  let job;
  let swapped = false;
  try {
    await writeJson(jobFile, { pid: process.pid });
    await onStep('locked');
    const { source, ...rest } = await prepare();
    job = { pid: process.pid, ...rest };
    await copyExactly(source, fresh, job.to);
    await writeJson(jobFile, job);
    await onStep('ready');
    await withoutLinks(target);
    await move(target, old);
    await onStep('moved-away');
    // Looked at after the move: from here on nobody can change it unseen.
    if (await folderDigest(old) !== job.from) throw new Error(`${target} was changed by someone else`);
    await move(fresh, target);
    swapped = true;
    await onStep('moved-in');
    await writeJson(job.recordFile, job.record);
    await onStep('recorded');
    await remove(old);
    await remove(box);
  } catch (error) {
    if (swapped) throw new Error(`${target} was replaced, but the last steps failed; ${RECOVER}. ${error.message}`, { cause: error });
    try {
      if (await infoOf(old)) await move(old, target);
    } catch (back) {
      throw new Error(`${error.message}. The earlier content couldn't be put back and is in ${old}; ${RECOVER}. ${back.message}`, { cause: error });
    }
    await remove(box);
    throw error;
  }
}

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

/** Cleans up after a crash: a change that was complete counts, any other is taken back. */
export async function recover({ target }) {
  const place = await withoutLinks(target);
  const box = boxOf(place);
  const old = path.join(box, 'old');
  const info = await infoOf(box);
  if (!info) return 'nothing-to-do';
  if (!info.isDirectory() || (await readdir(box)).some((name) => !/^(?:old|new|job\.json(?:\.[0-9a-f]+\.tmp)?)$/.test(name))) throw new Error(`${box} wasn't made by this tool; nothing was changed`);
  const job = await readJson(path.join(box, 'job.json'));
  if (job && job.pid !== process.pid && isRunning(job.pid)) throw new Error(`process ${job.pid} may still be changing ${place}; try again when it has ended`);

  const there = await digestOf(place);
  if (job?.recordFile && isDeepStrictEqual(await readJson(job.recordFile), job.record)) {
    await remove(old);
    await remove(box);
    return 'finished';
  }
  if (!(await infoOf(old))) {
    await remove(box);
    return 'not-started';
  }
  if (there === null) {
    await move(old, place);
    await remove(box);
    return 'taken-back';
  }
  if (!job?.recordFile || there !== job.to || await folderDigest(old) !== job.from) {
    throw new Error(`${place} was changed by someone else after the crash, so nothing was touched. The earlier content is in ${old}`);
  }
  await writeJson(job.recordFile, job.record);
  await remove(old);
  await remove(box);
  return 'finished';
}

// ---------------------------------------------------------------- publish and undo

const noStep = async () => {};

/** Checks everything again and returns what would be published. */
async function readyToPublish(folder, id) {
  const comparison = await readComparison(folder);
  const decisions = await readDecisions(comparison.folder);
  const last = decisions.at(-1);
  if (last?.decision !== 'publish') throw new Error(last ? 'the last decision is to keep the current version' : 'nobody has approved this yet; run "decide" first');
  if (id !== undefined && id !== last.id) throw new Error(`${id} is not the last decision about this comparison`);
  const { versions, evidence } = comparison;
  if (!isDeepStrictEqual(last.versions, versions) || !isDeepStrictEqual(last.evidence, evidence)) throw new Error('the approval is for other versions or another result than this comparison has now');
  const record = await readJson(recordOf(comparison.folder, last.id));
  if (record && record.state !== 'prepared') throw new Error(`approval ${last.id} was already used (${record.state}); every publication needs its own`);
  const target = await withoutLinks(last.target);
  refuseFor(await reasonsAgainst(comparison, await otherComparisons(comparison), target));
  return { comparison, decision: last, target };
}

/** Puts the approved version in place. `confirm` is the id of the decision. */
export async function publish({ comparison: folder, confirm, onStep = noStep }) {
  const { target } = await readyToPublish(folder, needText(confirm, '--confirm'));
  await swap(target, async () => {
    // Again, now that nobody else can publish here.
    const { comparison, decision } = await readyToPublish(folder, confirm);
    const { versions, frozen } = comparison;
    const own = publicationOf(comparison.folder, decision.id);
    const [before, after] = ['before', 'after'].map((name) => path.join(own, name));
    await remove(own);
    await mkdir(own, { recursive: true });
    await copyExactly(target, before, versions.current);
    await copyExactly(frozen.plan.proposed, after, versions.proposed);
    const record = { schemaVersion: 1, decision: decision.id, state: 'prepared', skill: decision.skill, versions, target };
    await writeJson(recordOf(comparison.folder, decision.id), record);
    return { source: after, from: versions.current, to: versions.proposed, recordFile: recordOf(comparison.folder, decision.id), record: { ...record, state: 'published', publishedAt: now() } };
  }, onStep);
  return { target };
}

async function readyToUndo(folder, id) {
  const full = path.resolve(folder);
  if (!/^[0-9a-f]{8}$/.test(id)) throw new Error('--confirm needs the id of a decision');
  const recordFile = recordOf(full, id);
  const record = await readJson(recordFile);
  if (record?.state !== 'published') throw new Error(record?.state === 'undone' ? `publication ${id} was already undone` : `${id} was not published`);
  const target = await withoutLinks(record.target);
  const before = path.join(publicationOf(full, id), 'before');
  if (await digestOf(before) !== record.versions.current) throw new Error(`the saved earlier version in ${before} is missing or was changed; nothing was touched`);
  const there = await digestOf(target);
  if (there !== record.versions.current && there !== record.versions.proposed) {
    throw new Error(`${target} was changed by someone else since it was published, so nothing was touched. The earlier version is in ${before}. Undo a later publication first, or save those changes and put that version back by hand; then run this again to record it`);
  }
  return { record, recordFile, target, before, isBack: there === record.versions.current };
}

/** Puts the exact earlier content back. `confirm` is the id of the decision that was published. */
export async function undo({ comparison: folder, confirm, by, reason, onStep = noStep }) {
  const person = { by: needText(by, '--by'), reason: needText(reason, '--reason') };
  const id = needText(confirm, '--confirm');
  const undone = (record) => ({ ...record, state: 'undone', undo: { ...person, undoneAt: now() } });
  const first = await readyToUndo(folder, id);
  if (await infoOf(boxOf(first.target))) throw new Error(`another change of ${first.target} is running or stopped halfway; if none is running, ${RECOVER}`);
  if (first.isBack) await writeJson(first.recordFile, undone(first.record));
  else {
    await swap(first.target, async () => {
      const { record, recordFile, before } = await readyToUndo(folder, id);
      return { source: before, from: record.versions.proposed, to: record.versions.current, recordFile, record: undone(record) };
    }, onStep);
  }
  return { target: first.target };
}

// ---------------------------------------------------------------- command line

const OPTIONS = {
  decide: ['comparison', 'target', 'approve', 'keep-current', 'by', 'reason'],
  publish: ['comparison', 'confirm'],
  undo: ['comparison', 'confirm', 'by', 'reason'],
  recover: ['target'],
};
const RECOVERED = {
  'nothing-to-do': 'Nothing stopped halfway here.',
  'not-started': 'The change had not begun. The folder is as it was.',
  'taken-back': 'The change was half done and was taken back. The earlier content is in place.',
  finished: 'The change was already complete. It is recorded now.',
};

export async function main(argv, { print = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(OPTIONS, command ?? '')) throw new Error(`say what to do: ${Object.keys(OPTIONS).join(', ')}. See scripts/skill-eval/README.md`);
  const { values } = parseArgs({ args: rest, options: Object.fromEntries(OPTIONS[command].map((name) => [name, { type: name === 'keep-current' ? 'boolean' : 'string' }])) });
  const [needed] = OPTIONS[command];
  const place = needText(values[needed], `--${needed}`);

  if (command === 'recover') {
    print(RECOVERED[await recover({ target: place })]);
    return 0;
  }
  if (command === 'decide') {
    const keep = values['keep-current'];
    if (keep && values.approve !== undefined) throw new Error('--approve and --keep-current exclude each other');
    if (keep || values.approve !== undefined) {
      const decision = await recordDecision({ ...values, comparison: place });
      print(keep ? `Recorded as ${decision.id}: the current version stays.` : `Recorded as ${decision.id}. Nothing is published yet. To publish: publish --comparison "${place}" --confirm ${decision.id}`);
      return 0;
    }
    const { text, reasons, code } = await review({ comparison: place, target: needText(values.target, '--target') });
    print(text);
    print(code ? `Nothing was decided. Only the owner approves: --approve ${code} --by <who> --reason <why>, or --keep-current` : `Publishing is not possible:\n${reasons.map((reason) => `- ${reason}`).join('\n')}`);
    return 2;
  }
  if (command === 'publish') {
    if (values.confirm === undefined) {
      const { decision, target } = await readyToPublish(place);
      print(`Nothing was published. This would replace ${target}\n  from ${short(decision.versions.current)} to ${short(decision.versions.proposed)}, approved by ${decision.by}: ${decision.reason}\nTo do it, with the owner's approval: --confirm ${decision.id}`);
      return 2;
    }
    const id = needText(values.confirm, '--confirm');
    const { target } = await publish({ comparison: place, confirm: id });
    print(`Published to ${target}. New attempts get the new version.\nTo go back: undo --comparison "${place}" --confirm ${id} --by <who> --reason <why>`);
    return 0;
  }
  if (values.confirm === undefined) {
    const decisions = await readDecisions(path.resolve(place));
    const records = (await Promise.all(decisions.map(({ id }) => readJson(recordOf(path.resolve(place), id))))).filter((record) => record?.state === 'published');
    print(records.length ? `Nothing was undone. Published from this comparison:\n${records.map((record) => `  ${record.target}, since ${record.publishedAt}: --confirm ${record.decision}`).join('\n')}` : 'Nothing from this comparison is published.');
    return 2;
  }
  const { target } = await undo({ comparison: place, confirm: values.confirm, by: values.by, reason: values.reason });
  print(`The earlier version is back in ${target}. New attempts get it; running ones keep what they started with.\nAdd the missed case to the tasks, so the next comparison finds it.`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`[skill-eval] ${error.message}\n`);
    process.exitCode = 1;
  });
}
