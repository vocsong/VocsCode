/**
 * Several ready changes checked as one commit (S16). If that passes, they land together through the one writer (S15),
 * and what lands is the commit that was checked. If it fails, `bisect.ts` says what to try next until the change that
 * breaks it is found. That one goes back with the evidence, and the rest is checked again as a whole.
 *
 * A rehearsal like S15: it takes only a disposable repository, and nothing in the app calls it. Off means a size of 1,
 * which is the default: one change goes the way of S15, and nothing is repeated, split or saved here.
 *
 * Each change keeps its own approval. Every one is asked about before each run and once more by the writer, and one that
 * is held, withdrawn or has a newer commit leaves with whatever is built on it. Each step is saved before the next, so a
 * closed app goes on where it was. A run that was cut off is simply run again.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { ReviewState } from '../../shared/review';
import { timedOut } from '../git/exec';
import { errorMessage } from '../util/async';
import { decide, triedOf, withDependents, withNeeds, type Member, type Tried } from './bisect';
import { askGit, bareGit, buildCandidate, combine, keep, readIn, type BuildRequest, type Candidate, type Change, type DisposableTarget, type Method } from './build';
import { candidateSchema, memberSchema, missingChecks, Writer, type Evidence, type Landed, type WriterDeps } from './write';

/** As many as may ever go together. The plan proposes 2 to 5. */
export const MAX_SIZE = 8;
/** Enough to find one or two among eight. */
const RUNS = 30;

/** A reviewed change that may land. */
export interface Ready extends Change {
  /** When it became ready. The oldest goes first. */
  at: number;
  /** The changes that have to land before it or with it. Those that have landed are not named any more. */
  needs?: string[] | undefined;
  /** Sensitive or expensive: it goes alone. */
  alone?: boolean | undefined;
  /** Policy, scope and runners in one word. Only the same go together. */
  kind?: string | undefined;
}

export interface BatchPlan extends Pick<BuildRequest, 'target' | 'method' | 'checks' | 'author'> {
  /** The most that go together. 1, also if it isn't given: no batches. */
  size?: number;
  /** How long the oldest waits for others, if there are fewer. */
  waitMs?: number;
  /** The most runs for one batch. */
  runs?: number;
}

/** What was found out about changes with exactly these commits. They wait until one has a new commit, or somebody asks again. */
export interface Finding {
  v: 1;
  repository: string;
  target: string;
  /** T, the failing commit on it, and the checks that failed there twice. */
  base: string;
  commit: string;
  checks: string[];
  /** The smallest set known to fail. */
  members: Array<{ id: string; head: string }>;
  /** The one that breaks it. Without it, they only fail together, and none of them is to blame. */
  culprit?: string | undefined;
  at: number;
}

/** Why one is not in the batch. Only `conflict`, `newer` and a `found` culprit are for its builder. */
export interface Left { id: string; why: 'held' | 'withdrawn' | 'newer' | 'conflict' | 'empty' | 'waits' | 'found'; detail: string }

type Ended =
  | Landed
  /** You said stop. What is known so far is kept. */
  | { state: 'stopped'; why: string }
  | { state: 'nothing' }
  | { state: 'waiting'; until: number }
  /** The checks could not run. That says nothing about a change, so nothing was split for it. */
  | { state: 'unavailable'; why: string }
  /** These checks pass and fail on one and the same commit. */
  | { state: 'unstable'; checks: string[] }
  /** The target fails without any of the changes. */
  | { state: 'target-fails'; checks: string[] }
  /** Too many runs. The smallest set known to fail. */
  | { state: 'undecided'; members: string[] };
/** `found`: everything still known about changes for this target, also from before a restart. */
export type BatchReport = Ended & { found: Finding[]; left: Left[] };

/** One set of changes on T, and every complete run of it. Without a candidate they can't be put together. */
interface SavedSet { members: string[]; candidate?: Candidate | undefined; runs: Evidence[][] }
interface Batch { v: 1; id: string; repository: string; target: string; method: Method; checks: string[]; base: string; members: Ready[]; sets: SavedSet[]; at: number }

const text = z.string().min(1);
const time = z.number();
const count = z.number().nullable();
// Loose: what a later version adds survives a change made by this one.
const evidenceSchema = z.looseObject({
  check: text, result: z.enum(['passed', 'failed', 'error', 'blocked', 'stale', 'waived', 'pending', 'skipped', 'not-run']),
  binding: z.looseObject({ base: text.nullable(), head: text }), tests: z.looseObject({ expected: count, run: count, skipped: count, failed: count })
});
const batchSchema = z.looseObject({
  v: z.literal(1), id: text, repository: text, target: text, method: z.enum(['squash', 'merge']), checks: z.array(text).min(1), base: text, at: time,
  members: z.array(z.looseObject({ id: text, branch: text, head: text, title: z.string(), at: time, needs: z.array(text).optional(), alone: z.boolean().optional(), kind: z.string().optional() })),
  // The target itself has no members.
  sets: z.array(z.looseObject({ members: z.array(text), candidate: candidateSchema.extend({ members: z.array(memberSchema) }).optional(), runs: z.array(z.array(evidenceSchema)) }))
});
const findingSchema = z.looseObject({
  v: z.literal(1), repository: text, target: text, base: text, commit: text, checks: z.array(text), members: z.array(z.looseObject({ id: text, head: text })).min(1), culprit: text.optional(), at: time
});
/** The companion file with the two fields that are only read here. An older version keeps them. */
type Saved = ReviewState & { batches?: unknown; batchFindings?: unknown };

export interface BatchDeps extends Pick<WriterDeps, 'store' | 'now' | 'move'> {
  /** Whether this change may not land: its own approval for this commit, a hold, a stop. Asked again and again. */
  refuses(change: Change): string | undefined | Promise<string | undefined>;
  /** Stop all automation: nothing runs and nothing lands. */
  stopped(): string | undefined;
  /** Runs every named check on exactly this commit, and says which one it was. */
  test(candidate: Candidate): Promise<readonly Evidence[]>;
}

/** The checks that failed on exactly this commit. Undefined: not all of them ran to an end, and none failed. */
function failedChecks(candidate: Candidate, runs: readonly Evidence[]): string[] | undefined {
  const missing = missingChecks(candidate, runs);
  const failed = missing.filter((check) => runs.some((run) => run.check === check && run.binding.head === candidate.commit && run.binding.base === candidate.base && (run.result === 'failed' || Boolean(run.tests.failed))));
  return failed.length || !missing.length ? failed : undefined;
}
const asTried = ({ members, candidate, runs }: SavedSet): Tried => ({ members, runs: candidate ? runs.map((run) => failedChecks(candidate, run) ?? []) : [], impossible: !candidate });

const ids = (members: readonly Member[]): string[] => members.map(({ id }) => id);
const WAITS = 'It is built on a change that is not in this batch.';

type How = Pick<BuildRequest, 'target' | 'method' | 'checks' | 'author'>;

/** Puts them on `base` one after the other. One that doesn't go on leaves, with whatever is built on it. */
async function assemble(workspace: string, base: string, members: readonly Ready[], { target, method, checks, author }: How): Promise<{ candidate?: Candidate; left: Left[] }> {
  const left: Left[] = [];
  const made: Candidate['members'] = [];
  const start = await askGit(workspace, ['rev-parse', '--verify', `${base}^{tree}`]);
  let on = { commit: base, tree: start };
  const leave = (id: string, why: Left['why'], detail: string) => {
    left.push({ id, why, detail });
    // What is there already is no reason for the others to wait.
    if (why !== 'empty') left.push(...withDependents(members, [id]).filter((other) => other !== id && !left.some((entry) => entry.id === other)).map((other): Left => ({ id: other, why: 'waits', detail: WAITS })));
  };
  for (const member of members) {
    const { id, branch, head, title } = member;
    if (left.some((entry) => entry.id === id)) continue;
    const next = await combine(workspace, on.commit, member, { method, author });
    if ('files' in next) {
      const alone = await combine(workspace, base, member, { method, author });
      const files = next.files.join(', ');
      if ('files' in alone) leave(id, 'conflict', `It conflicts with ${target}: ${alone.files.join(', ')}.`);
      else leave(id, 'waits', `It conflicts with another change of this batch: ${files}.`);
    } else if (next.tree === on.tree) leave(id, 'empty', 'Everything in it is there already.');
    else {
      made.push({ id, branch, head, title, commit: next.commit });
      on = next;
    }
  }
  // The target alone is a candidate too, for the checks only: the writer takes none without a change.
  if (!made.length && members.length) return { left };
  await keep(workspace, on.commit);
  return { candidate: { target, base, method, members: made, tree: on.tree, commit: on.commit, checks: [...checks] }, left };
}

export class Batches {
  private last: Promise<unknown> = Promise.resolve();

  private constructor(private readonly host: DisposableTarget, private readonly deps: BatchDeps, private readonly writer: Writer, private readonly late: Map<string, string>) {}

  /** Becomes the writer for this repository, as `Writer.open` does. */
  static async open(host: DisposableTarget, deps: BatchDeps): Promise<Batches> {
    const late = new Map<string, string>();
    const refuses = async ({ members }: Candidate): Promise<string | undefined> => {
      for (const member of members) {
        const why = await deps.refuses(member);
        if (why !== undefined) { late.set(member.id, why); return why; }
      }
      // Last, so that nothing is waited for after it.
      return deps.stopped();
    };
    const { store, now, move } = deps;
    return new Batches(host, deps, await Writer.open(host, { store, now, refuses, ...(move ? { move } : {}) }), late);
  }

  /** One batch to its end, or as far as it gets. `ready`: everything that may land now. One that isn't named any more leaves. */
  run(ready: readonly Ready[], workspace: string, plan: BatchPlan): Promise<BatchReport> {
    const result = this.last.then(async () => {
      const left: Left[] = [];
      const ended = await this.advance(ready, workspace, plan, left);
      return { ...ended, left, found: this.findings(plan.target) };
    });
    this.last = result.then(() => undefined, () => undefined);
    return result;
  }

  findings(target: string): Finding[] { return this.read(this.deps.store.current).findings.filter((entry) => entry.repository === this.host.dir && entry.target === target); }

  /** Somebody asks for it again, so what was found about it no longer holds it. */
  async again(id: string): Promise<void> { await this.forget((entry) => entry.members.some((member) => member.id === id)); }

  private async advance(ready: readonly Ready[], workspace: string, plan: BatchPlan, left: Left[]): Promise<Ended> {
    if (new Set(ids(ready)).size !== ready.length) throw new Error('A change was named twice.');
    if (!plan.checks.length) throw new Error('Nothing was named that has to pass, so nothing could land.');
    const size = Math.min(MAX_SIZE, Math.max(1, Math.floor(plan.size ?? 1)));
    this.late.clear();
    const stop = this.deps.stopped();
    if (stop !== undefined) return { state: 'stopped', why: stop };
    await this.forget(({ culprit, members }) => members.some(({ id, head }) => (culprit === undefined || culprit === id) && ready.some((change) => change.id === id && change.head !== head)));

    let batch = this.open(plan.target);
    if (batch && (size === 1 || batch.method !== plan.method || [...batch.checks].sort().join('\n') !== [...plan.checks].sort().join('\n'))) {
      await this.close(batch);
      batch = undefined;
    }
    if (batch) {
      const whole = triedOf(batch.sets, ids(batch.members))?.candidate;
      // It went out before the app was closed, so the first question is what became of it.
      if (whole && this.writer.landings().some(({ state, candidate }) => state !== 'failed' && candidate.commit === whole.commit && candidate.target === whole.target)) return this.land(batch, workspace);
      if (!await this.hasAll(workspace, batch)) batch.sets = [];
      const { members } = batch;
      left.push(...ready.filter(({ id }) => !members.some((member) => member.id === id)).map(({ id }): Left => ({ id, why: 'waits', detail: 'Another batch is being checked.' })));
    } else {
      const chosen = await this.choose(ready, workspace, plan, size, left);
      if ('state' in chosen) return chosen;
      const [only] = chosen.members;
      if (size === 1 && only) return this.alone(only, workspace, plan, left);
      batch = { v: 1, id: `batch_${randomBytes(6).toString('hex')}`, repository: this.host.dir, target: plan.target, method: plan.method, checks: [...plan.checks], ...chosen, sets: [], at: this.deps.now() };
    }

    for (;;) {
      const halt = this.deps.stopped();
      if (halt !== undefined) return { state: 'stopped', why: halt };
      await this.takeOut(batch, ready, left);
      if (!batch.members.length) { await this.close(batch); return { state: 'nothing' }; }
      const all = ids(batch.members);
      const whole = triedOf(batch.sets, all);
      if (!whole?.candidate || !whole.runs.length && await this.host.tip(batch.target) !== batch.base) {
        await this.buildWhole(batch, workspace, plan, left);
        continue;
      }
      const next = decide(batch.members, batch.sets.map(asTried), plan.runs ?? RUNS);
      switch (next.do) {
        case 'run': {
          const why = await this.try(batch, next.members, workspace, plan);
          if (why !== undefined) return { state: 'unavailable', why };
          break;
        }
        case 'land': {
          this.late.clear();
          const end = await this.land(batch, workspace);
          // Somebody held one in the last moment: the others go on without it.
          if (end.state !== 'refused' || end.rebuild || !this.late.size) return end;
          break;
        }
        case 'found': {
          const { members, culprit, checks } = next.broken;
          const { base, target } = batch;
          const finding: Finding = {
            v: 1, repository: this.host.dir, target, base, checks, commit: triedOf(batch.sets, members)?.candidate?.commit ?? base, at: this.deps.now(),
            members: batch.members.filter(({ id }) => members.includes(id)).map(({ id, head }) => ({ id, head })), ...(culprit === undefined ? {} : { culprit })
          };
          const out = culprit === undefined ? members : [culprit];
          this.leave(batch, out, 'found', culprit === undefined ? `These only fail together: ${members.join(', ')}.` : `It fails ${checks.join(', ')}, and without it they pass.`, left);
          await this.save(batch, finding);
          break;
        }
        case 'unstable': await this.close(batch); return { state: 'unstable', checks: next.checks };
        case 'target': await this.close(batch); return { state: 'target-fails', checks: next.checks };
        case 'undecided': await this.close(batch); return { state: 'undecided', members: next.members };
      }
    }
  }

  /** One change, exactly as in S15. */
  private async alone({ id, branch, head, title }: Ready, workspace: string, { target, method, checks, author }: BatchPlan, left: Left[]): Promise<Ended> {
    const built = await buildCandidate(this.host, workspace, { target, method, checks, author, change: { id, branch, head, title } });
    if (built.state === 'built') return this.writer.land(built.candidate, workspace, await this.deps.test(built.candidate));
    left.push(built.state === 'conflict' ? { id, why: 'conflict', detail: `It conflicts with ${target}: ${built.files.join(', ')}.` }
      : built.state === 'newer' ? { id, why: 'newer', detail: 'It has another commit by now.' } : { id, why: 'empty', detail: 'Everything in it is there already.' });
    return { state: 'nothing' };
  }

  /** Those that go together: what others need first, then the oldest. */
  private async choose(ready: readonly Ready[], workspace: string, plan: BatchPlan, size: number, left: Left[]): Promise<{ base: string; members: Ready[] } | Ended> {
    const line: Ready[] = [];
    for (const change of ready) {
      const why = await this.unfit(change);
      if (why) left.push(why);
      else line.push(structuredClone(change));
    }
    line.sort((one, other) => one.at - other.at);
    const members: Ready[] = [];
    const wait = (id: string, detail: string) => { left.push({ id, why: 'waits', detail }); };
    if (!line.length) return { state: 'nothing' };
    const { base } = await readIn(this.host, workspace, plan.target, line.map(({ branch }) => branch));
    const touched = new Map<string, string[]>();
    for (;;) {
      const index = line.findIndex(({ needs }) => (needs ?? []).every((need) => members.some(({ id }) => id === need)));
      const [change] = index < 0 ? [] : line.splice(index, 1);
      if (!change) break;
      const [first] = members;
      if (members.length >= size) { wait(change.id, 'The batch is full.'); continue; }
      if (first && (first.alone || change.alone || first.kind !== change.kind)) { wait(change.id, 'It doesn’t go together with the others.'); continue; }
      if (size > 1) {
        const files = await this.touches(workspace, base, change.head);
        if (!files) { left.push({ id: change.id, why: 'conflict', detail: `It has no history in common with ${plan.target}.` }); continue; }
        const under = withNeeds([...members, change], [change.id]);
        const shared = members.filter(({ id }) => !under.includes(id)).flatMap(({ id }) => touched.get(id) ?? []).filter((file) => files.includes(file));
        if (shared.length) { wait(change.id, `Another change of this batch touches the same files: ${[...new Set(shared)].join(', ')}.`); continue; }
        touched.set(change.id, files);
      }
      members.push(change);
    }
    for (const { id } of line) wait(id, WAITS);
    const [oldest] = members;
    if (!oldest) return { state: 'nothing' };
    const until = Math.min(...members.map(({ at }) => at)) + (plan.waitMs ?? 0);
    return size > 1 && members.length < size && !oldest.alone && until > this.deps.now() ? { state: 'waiting', until } : { base, members };
  }

  /** The files a change touches since it left the target. Undefined: it never was on it. */
  private async touches(workspace: string, base: string, head: string): Promise<string[] | undefined> {
    const common = await bareGit(workspace, ['merge-base', base, head]);
    if (common.code === 1 && !timedOut(common)) return undefined;
    return (await askGit(workspace, ['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`])).split('\0').filter(Boolean);
  }

  /** Why it can't be in a batch right now, whatever the others are. */
  private async unfit(change: Ready): Promise<Left | undefined> {
    const { id, branch, head } = change;
    const late = this.late.get(id);
    this.late.delete(id);
    const held = late ?? await this.deps.refuses(change);
    if (held !== undefined) return { id, why: 'held', detail: held };
    const tip = await this.host.tip(branch);
    if (tip !== head) return tip === undefined ? { id, why: 'withdrawn', detail: 'Its branch is gone.' } : { id, why: 'newer', detail: 'It has another commit by now.' };
    const found = this.read(this.deps.store.current).findings.find((entry) => entry.repository === this.host.dir && (entry.culprit === undefined || entry.culprit === id) && entry.members.some((member) => member.id === id && member.head === head));
    return found && { id, why: 'found', detail: found.culprit === undefined ? `These only fail together: ${found.members.map((member) => member.id).join(', ')}.` : `It fails ${found.checks.join(', ')}.` };
  }

  private leave(batch: Batch, out: readonly string[], why: Left['why'], detail: string, left: Left[]): void {
    const gone = withDependents(batch.members, out);
    left.push(...gone.map((id): Left => out.includes(id) ? { id, why, detail } : { id, why: 'waits', detail: WAITS }));
    batch.members = batch.members.filter(({ id }) => !gone.includes(id));
  }

  /** What was found out about the others stays true without them. */
  private async takeOut(batch: Batch, ready: readonly Ready[], left: Left[]): Promise<void> {
    const before = batch.members.length;
    for (const member of [...batch.members]) {
      if (!batch.members.includes(member)) continue;
      const offered = ready.find(({ id }) => id === member.id);
      const why = !offered ? { why: 'withdrawn' as const, detail: 'It is not ready to land any more.' } : offered.head !== member.head || offered.branch !== member.branch ? { why: 'newer' as const, detail: 'It has another commit by now.' } : await this.unfit(member);
      if (why) this.leave(batch, [member.id], why.why, why.detail, left);
    }
    if (batch.members.length !== before) await this.save(batch);
  }

  /** All that are left, on the target as it is now. What was tried on an older one counts for nothing. */
  private async buildWhole(batch: Batch, workspace: string, plan: BatchPlan, left: Left[]): Promise<void> {
    const { base, heads } = await readIn(this.host, workspace, batch.target, batch.members.map(({ branch }) => branch));
    if (base !== batch.base) Object.assign(batch, { base, sets: [] });
    // One got a newer commit just now, and leaves next.
    if (batch.members.some(({ head }, index) => heads[index] !== head)) return;
    const { candidate, left: out } = await assemble(workspace, base, batch.members, plan);
    left.push(...out);
    batch.members = batch.members.filter(({ id }) => !out.some((entry) => entry.id === id));
    if (candidate) this.put(batch, { members: ids(batch.members), candidate, runs: [] });
    await this.save(batch);
  }

  /** One more run of these. A text: the checks could not run, and why. */
  private async try(batch: Batch, members: string[], workspace: string, plan: BatchPlan): Promise<string | undefined> {
    let set = triedOf(batch.sets, members);
    if (!set) {
      const { candidate, left } = await assemble(workspace, batch.base, batch.members.filter(({ id }) => members.includes(id)), plan);
      set = { members, runs: [], ...(candidate && !left.length ? { candidate } : {}) };
      this.put(batch, set);
      await this.save(batch);
    }
    const { candidate } = set;
    if (!candidate) return undefined;
    let runs: readonly Evidence[] = [];
    let why = '';
    try { runs = await this.deps.test(structuredClone(candidate)); } catch (error) { why = errorMessage(error); }
    if (failedChecks(candidate, runs)) {
      set.runs.push(structuredClone([...runs]));
      await this.save(batch);
      return undefined;
    }
    // A whole that could not be checked is built anew, so that no run of the commit that lands is left out.
    if (!set.runs.length) {
      batch.sets = batch.sets.filter((entry) => entry !== set);
      await this.save(batch);
    }
    return why || `Not run to an end on ${candidate.commit}: ${missingChecks(candidate, runs).join(', ')}.`;
  }

  private async land(batch: Batch, workspace: string): Promise<Landed> {
    const whole = triedOf(batch.sets, ids(batch.members));
    if (!whole?.candidate) throw new Error('There is nothing that was checked as a whole.');
    const end = await this.writer.land(whole.candidate, workspace, whole.runs.flat());
    if (end.state === 'landed' || end.state === 'refused' && end.rebuild) await this.close(batch);
    return end;
  }

  /** Whether the scratch repository still has every commit that was built for it. */
  private async hasAll(workspace: string, { base, sets, members }: Batch): Promise<boolean> {
    const commits = [base, ...members.map(({ head }) => head), ...sets.flatMap(({ candidate }) => candidate ? [candidate.commit] : [])];
    const runs = await Promise.all(commits.map((commit) => bareGit(workspace, ['cat-file', '-e', `${commit}^{commit}`])));
    return runs.every(({ code }) => code === 0);
  }

  private put(batch: Batch, set: SavedSet): void {
    const before = triedOf(batch.sets, set.members);
    batch.sets = [...batch.sets.filter((entry) => entry !== before), set];
  }

  private open(target: string): Batch | undefined {
    const found = this.read(this.deps.store.current).batches.find((entry) => entry.repository === this.host.dir && entry.target === target);
    return found && structuredClone(found);
  }

  private read({ batches, batchFindings }: Readonly<Saved>): { batches: Batch[]; findings: Finding[] } {
    const saved = z.array(batchSchema).safeParse(batches ?? []);
    const findings = z.array(findingSchema).safeParse(batchFindings ?? []);
    if (!saved.success || !findings.success) throw new Error('What was saved of earlier batches can’t be read, so nothing lands.');
    return { batches: saved.data, findings: findings.data };
  }

  private async save(batch: Batch, finding?: Finding): Promise<void> {
    await this.deps.store.update((draft: Saved) => {
      const { batches, findings } = this.read(draft);
      draft.batches = [...batches.filter(({ id }) => id !== batch.id), structuredClone(batch)];
      if (finding) draft.batchFindings = [...findings, finding];
    });
  }

  private async close({ id }: Batch): Promise<void> {
    if (!this.read(this.deps.store.current).batches.some((entry) => entry.id === id)) return;
    await this.deps.store.update((draft: Saved) => { draft.batches = this.read(draft).batches.filter((entry) => entry.id !== id); });
  }

  private async forget(gone: (finding: Finding) => boolean): Promise<void> {
    const mine = (entry: Finding) => entry.repository === this.host.dir && gone(entry);
    if (!this.read(this.deps.store.current).findings.some(mine)) return;
    await this.deps.store.update((draft: Saved) => { draft.batchFindings = this.read(draft).findings.filter((entry) => !mine(entry)); });
  }
}
