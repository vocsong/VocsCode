/**
 * The one writer (S15): moves a target from T to I, and only if it is still T, I passed every named check, and nobody
 * else became the writer. Saved before it is sent, and settled by what the target says afterwards, so neither a lost
 * answer nor a closed app is taken for a failure or sent again on a guess. A rehearsal: see `build.ts`.
 *
 * The lease is a ref in the target's repository, checked in the same transaction as the move. Taking a new one makes
 * every older request void, also one that is still on its way. Only then is "it hasn't moved" an answer.
 *
 * `land` takes one change or a batch of them (S16, `batch.ts`) alike.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { ReviewState } from '../../shared/review';
import type { CheckRun, VerificationBinding } from '../../shared/verification';
import { failure, timedOut } from '../git/exec';
import type { ReviewStore } from '../review/store';
import { errorMessage } from '../util/async';
import { askGit, bareGit, deliver, isAsBuilt, type Candidate, type DisposableTarget } from './build';

const WRITER = 'refs/vocs/writer';
const text = z.string().min(1);
// Loose: what a later version adds survives a change made by this one.
export const memberSchema = z.looseObject({ id: text, branch: text, head: text, title: z.string(), commit: text });
export const candidateSchema = z.looseObject({
  target: text, base: text, method: z.enum(['squash', 'merge']), tree: text, commit: text, checks: z.array(text).min(1), members: z.array(memberSchema).min(1)
});
const landingSchema = z.looseObject({
  v: z.literal(1), id: text, repository: text,
  candidate: candidateSchema,
  tested: z.array(z.object({ check: text, commit: text })),
  state: z.enum(['intent', 'unclear', 'landed', 'failed']),
  detail: z.string().optional(), at: z.number(), settledAt: z.number().optional()
});
/** One move of a target from T to I, saved before it is sent. */
export interface Landing {
  v: 1;
  id: string;
  /** The folder of the disposable repository. */
  repository: string;
  candidate: Candidate;
  /** What each check ran on, as its runner said (X). */
  tested: Array<{ check: string; commit: string }>;
  /** `intent`: it may have gone out. `unclear`: nobody could say yet. `landed` and `failed` are final. */
  state: 'intent' | 'unclear' | 'landed' | 'failed';
  detail?: string | undefined;
  at: number;
  settledAt?: number | undefined;
}

/** The companion file with the one field that is only read here. Every version keeps it, and one without it has none. */
type Saved = ReviewState & { landings?: unknown };

/** A `CheckRun`, or as much of one as counts here. `binding.head` is the commit it ran on. */
export type Evidence = Pick<CheckRun, 'check' | 'result' | 'tests'> & { binding: Pick<VerificationBinding, 'base' | 'head'> };

/** `rebuild`: what was built can't land any more. Without it, something is missing or in the way. */
interface Refused { state: 'refused'; why: string; rebuild: boolean }
export type Landed = { state: 'landed'; landing: Landing } | Refused | { state: 'unclear'; why: string };

export interface Move { target: string; from: string; to: string; lease: string }
/** Undefined: it moved. A text: it surely did not, and why. Throws if there is no telling. */
type Mover = (host: DisposableTarget, move: Move) => Promise<string | undefined>;

export const moveTarget: Mover = async (host, { target, from, to, lease }) => {
  const run = await bareGit(host.dir, ['update-ref', '--no-deref', '--stdin'], `start\nverify ${WRITER} ${lease}\nupdate refs/heads/${target} ${to} ${from}\nprepare\ncommit\n`);
  if (run.code === null || timedOut(run)) throw new Error(failure(run));
  return run.code === 0 ? undefined : failure(run);
};

export interface WriterDeps {
  store: ReviewStore;
  now(): number;
  /** Approvals, holds, rights and Stop all, asked again as the last thing before it goes out. Why it must not go. */
  refuses(candidate: Candidate): string | undefined | Promise<string | undefined>;
  /** For tests: an answer that gets lost. */
  move?: Mover;
}

/** The checks that did not pass on exactly I, built on exactly T. One that failed there and passed later doesn't count. */
export function missingChecks({ base, commit, checks }: Candidate, runs: readonly Evidence[]): string[] {
  return checks.filter((check) => {
    const own = runs.filter((run) => run.check === check && run.binding.head === commit && run.binding.base === base);
    return !own.length || own.some(({ result, tests }) => result !== 'passed' || tests.run === 0 || Boolean(tests.failed));
  });
}

/** Whether the app may say **exact**: what was tested, what was built and what landed are one commit. */
export const isExact = ({ state, tested, candidate: { checks, commit } }: Landing): boolean =>
  state === 'landed' && checks.every((check) => tested.some((run) => run.check === check)) && tested.every((run) => run.commit === commit);

const isOpen = ({ state }: Landing): boolean => state === 'intent' || state === 'unclear';
const refused = (why: string, rebuild = false): Refused => ({ state: 'refused', why, rebuild });
const TAKEN = 'Another writer took over this repository.';
const MOVED = 'The target moved, so what was tested is no longer what would land.';

export class Writer {
  private last: Promise<unknown> = Promise.resolve();

  private constructor(private readonly host: DisposableTarget, private readonly deps: WriterDeps, private lease: string) {}

  /** Becomes the writer, which ends the one before it, and finds out what became of everything that is still open. */
  static async open(host: DisposableTarget, deps: WriterDeps): Promise<Writer> {
    await deps.store.load();
    const writer = new Writer(host, deps, await askGit(host.dir, ['for-each-ref', '--format=%(objectname)', WRITER]));
    writer.landings();
    await writer.renew();
    await writer.settleOpen();
    return writer;
  }

  /** Of this repository. Throws if they can't be read: one of them may have gone out. */
  landings(): Landing[] { return this.read(this.deps.store.current).filter(({ repository }) => repository === this.host.dir); }

  /** One at a time. Whatever it can't be sure of ends in `refused` or `unclear`, never in a second try. */
  land(candidate: Candidate, workspace: string, runs: readonly Evidence[]): Promise<Landed> {
    const result = this.last.then(() => this.landNext(candidate, workspace, runs));
    this.last = result.then(() => undefined, () => undefined);
    return result;
  }

  private async landNext(candidate: Candidate, workspace: string, runs: readonly Evidence[]): Promise<Landed> {
    await this.settleOpen();
    const of = this.landings().filter((entry) => entry.candidate.target === candidate.target);
    const open = of.find(isOpen);
    if (open) return { state: 'unclear', why: open.detail ?? 'Nobody knows yet what became of the one before it.' };
    const before = of.find((entry) => entry.state === 'landed' && entry.candidate.commit === candidate.commit);
    if (before) return { state: 'landed', landing: before };

    const problem = await this.problem(candidate, workspace, runs);
    if (problem) return problem;
    await deliver(this.host, workspace, candidate);
    const landing: Landing = {
      v: 1, id: `landing_${randomBytes(6).toString('hex')}`, repository: this.host.dir, candidate: structuredClone(candidate), state: 'intent', at: this.deps.now(),
      tested: runs.filter(({ check, binding }) => candidate.checks.includes(check) && binding.head === candidate.commit).map(({ check, binding }) => ({ check, commit: binding.head }))
    };
    await this.change((all) => {
      if (all.some((entry) => isOpen(entry) && entry.repository === landing.repository && entry.candidate.target === candidate.target)) throw new Error('Another one is on its way to that branch.');
      return [...all, landing];
    });
    // Saving took a moment, in which somebody may have said stop.
    const late = await this.problem(candidate, workspace, runs).catch((error: unknown) => refused(errorMessage(error)));
    if (late) {
      await this.end(landing, 'failed', late.why);
      return late;
    }
    const { target, base: from, commit: to } = candidate;
    let no: string | undefined;
    let answered = true;
    try { no = await (this.deps.move ?? moveTarget)(this.host, { target, from, to, lease: this.lease }); } catch (error) { no = errorMessage(error); answered = false; }
    // If this can't be saved, it stays open and is looked up later.
    const settled = await this.settle(landing, no, !answered).catch((error: unknown): Landing => ({ ...landing, state: 'unclear', detail: errorMessage(error) }));
    if (settled.state === 'landed') return { state: 'landed', landing: settled };
    if (isOpen(settled)) return { state: 'unclear', why: settled.detail ?? 'The target did not say what became of it.' };
    return await this.problem(candidate, workspace, runs) ?? refused(settled.detail ?? 'The target refused it.');
  }

  /** Why it can't go right now. What the user and the rules say comes last, so nothing is waited for after it. */
  private async problem(candidate: Candidate, workspace: string, runs: readonly Evidence[]): Promise<Refused | undefined> {
    const missing = missingChecks(candidate, runs);
    if (missing.length) return refused(`Not passed on ${candidate.commit}, the commit that would land: ${missing.join(', ')}.`);
    if (!await isAsBuilt(workspace, candidate)) return refused('This is not the commit that was built from the target and the change.', true);
    for (const { branch, head, title } of candidate.members) {
      if (await this.host.tip(branch) !== head) return refused(`“${title}” has another commit by now.`, true);
    }
    if (await askGit(this.host.dir, ['for-each-ref', '--format=%(objectname)', WRITER]) !== this.lease) return refused(TAKEN);
    if (await this.host.tip(candidate.target) !== candidate.base) return refused(MOVED, true);
    const why = await this.deps.refuses(candidate);
    return why === undefined ? undefined : refused(why);
  }

  private async settleOpen(): Promise<void> {
    for (const entry of this.landings().filter(isOpen)) await this.settle(entry, entry.detail, true);
  }

  /** What became of it, as the target shows. `fence`: it may still be on its way, so it is made void first. */
  private async settle(landing: Landing, detail: string | undefined, fence: boolean): Promise<Landing> {
    try {
      if (fence) await this.renew();
      const { target, base, commit } = landing.candidate;
      const tip = await this.host.tip(target);
      const landed = tip !== undefined && (await askGit(this.host.dir, ['rev-list', '--first-parent', tip, `^${base}`])).split(/\r?\n/).includes(commit);
      return await this.end(landing, landed ? 'landed' : 'failed', landed ? undefined : detail ?? (tip === base ? 'It did not go out.' : MOVED));
    } catch (error) {
      return this.end(landing, 'unclear', errorMessage(error));
    }
  }

  private async end(landing: Landing, state: Landing['state'], detail: string | undefined): Promise<Landing> {
    const { detail: _before, ...rest } = landing;
    const ended: Landing = { ...rest, state, ...(detail === undefined ? {} : { detail }), ...(state === 'unclear' ? {} : { settledAt: this.deps.now() }) };
    await this.change((all) => all.map((entry) => entry.id === landing.id && isOpen(entry) ? ended : entry));
    return ended;
  }

  /** A new lease, if nobody else took it meanwhile. */
  private async renew(): Promise<void> {
    const next = await askGit(this.host.dir, ['hash-object', '-w', '--stdin'], randomBytes(16).toString('hex'));
    const run = await bareGit(this.host.dir, ['update-ref', '--no-deref', WRITER, next, this.lease]);
    if (run.code !== 0) throw new Error(run.code === null || timedOut(run) ? failure(run) : TAKEN);
    this.lease = next;
  }

  private read({ landings }: Readonly<Saved>): Landing[] {
    const { data, success } = z.array(landingSchema).safeParse(landings ?? []);
    if (!success) throw new Error('What was saved of earlier landings can’t be read, so nothing lands.');
    return data;
  }

  private async change(change: (all: Landing[]) => Landing[]): Promise<void> {
    await this.deps.store.update((draft: Saved) => { draft.landings = change(this.read(draft)); });
  }
}
