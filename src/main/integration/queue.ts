/**
 * Pull requests in order: per repository and target branch one merge at a time, the one that asked first before the
 * others that are ready too. It never allows a merge: `JobPr` decides that before a turn, in it, and once more in the
 * moment the merge goes out.
 *
 * For S15 and later: `enter` gives a job its place and the `Turn` to merge in. `Turn.run` waits for it, `Turn.blocked`
 * says why it has to wait longer, and `Turn.send` is the only thing that sends. All else is order and bookkeeping.
 */
import { githubRepoFromUrl } from '../../shared/github-pull-request';
import type { MergeItem, MergeQueueView, MergeTarget } from '../../shared/merge-queue';
import type { PrResult } from '../git/exec';
import type { PrFacts } from '../git/github';
import type { ReviewStore } from '../review/store';
import { MergeOperations, newMergeId, QueueRecords, sameTarget } from './operations';

/** How long one that is brought up to date keeps its turn. After about as long the user is asked about it. */
const PREPARES_MS = 45 * 60_000;
export const UNCLEAR = 'The merge was sent, and GitHub has not confirmed it. It is not sent again. The app looks again in a minute, and tells you how it goes.';

/** What is asked to be merged. */
export interface MergeWish { jobId: string; url: string; head: string; base: string; at: number }

export interface QueueDeps {
  store(): ReviewStore | undefined;
  facts(target: { url: string }): Promise<PrFacts | null | undefined>;
  now(): number;
  warn(what: string): (error: unknown) => void;
  /** Whether this job's wish still stands, so that it would go if it were ready. Anything else must not hold up another job. */
  stands(item: MergeItem): boolean;
  titleOf(jobId: string): string;
}

interface Waiting { at: number; start?: () => void }
const before = (one: Pick<MergeItem, 'at'>, other: Pick<MergeItem, 'at'>): boolean => one.at < other.at;

/** One at a time per target. Whoever is about to be ready and has the better place goes first. */
class Turns {
  private readonly lines = new Map<string, { busy: boolean; waiting: Set<Waiting> }>();

  arrive(key: string, { at }: MergeItem): { run<T>(work: () => Promise<T>): Promise<T>; leave(): void } {
    const line = this.lines.get(key) ?? { busy: false, waiting: new Set<Waiting>() };
    this.lines.set(key, line);
    const own: Waiting = { at };
    line.waiting.add(own);
    const next = () => {
      if (line.busy) return;
      const [first, ...others] = line.waiting;
      if (first) others.reduce((best, other) => before(other, best) ? other : best, first).start?.();
      else this.lines.delete(key);
    };
    return {
      leave: () => { if (line.waiting.delete(own)) next(); },
      run: async (work) => {
        await new Promise<void>((resolve) => {
          own.start = () => { line.busy = true; line.waiting.delete(own); resolve(); };
          next();
        });
        try { return await work(); } finally { line.busy = false; next(); }
      }
    };
  }
}

export interface Turn {
  /** Once it is this one's turn. */
  run<T>(work: () => Promise<T>): Promise<T>;
  /** Asked in its turn: why it has to let others go first after all. */
  blocked(): Promise<string | undefined>;
  /** Whether it is being brought up to date with its target, and keeps its turn meanwhile. */
  prepares(yes: boolean): Promise<void>;
  /** Why the merge that was sent for this commit did not land. It is not sent again unless somebody asks. */
  failed(): string | undefined;
  /** Saves the merge, sends it once, and finds out what came of it. Undefined: GitHub has merged this commit. */
  send(send: (wanted: () => boolean) => Promise<PrResult>, wanted: () => boolean): Promise<string | undefined>;
  /** Whether somebody merged it meanwhile. */
  isMerged(): Promise<boolean>;
  /** It is over for now, and `why` it has not gone. */
  end(why: string, held: boolean): Promise<void>;
}

export class MergeQueue {
  readonly operations: MergeOperations;
  private readonly records: QueueRecords;
  private readonly turns = new Turns();

  constructor(private readonly deps: QueueDeps) {
    this.records = new QueueRecords(() => deps.store());
    this.operations = new MergeOperations(this.records, (url) => deps.facts({ url }), () => deps.now());
  }

  get on(): boolean { return this.records.read().on; }

  /** Only the user's window comes here. Places are kept, and a merge that is on its way is settled in any case. */
  async set(on: boolean): Promise<void> {
    const store = this.deps.store();
    if (store?.problem) throw new Error(store.problem);
    if (on !== this.on) await this.records.change((draft) => draft.on(on));
  }

  /** GitHub was asked about a pull request of this job, so what was open about it may be settled. */
  async saw(jobId: string, facts: PrFacts): Promise<void> {
    for (const entry of this.operations.open((other) => other.jobId === jobId && other.url === facts.url)) await this.operations.reconcile(entry, facts);
  }

  /** A merge of this job went out, and nobody knows yet what came of it. */
  isUnclear(jobId: string): boolean { return this.operations.open((entry) => entry.jobId === jobId).length > 0; }

  /** Whether the app merged it, also if it only found that out later. */
  hasLanded(jobId: string, url: string): boolean { const last = this.operations.last(jobId); return last?.state === 'landed' && last.url === url; }

  async enter({ jobId, url, head, base: target, at }: MergeWish): Promise<Turn> {
    const repository = githubRepoFromUrl(url)?.toLowerCase();
    if (!repository) throw new Error('This is no pull request on GitHub.');
    const key = { repository, target };
    const known = this.itemOf(jobId);
    const item: MergeItem = known && known.head === head && known.url === url && sameTarget(known, key) ? known : { v: 1, id: newMergeId('turn'), jobId, ...key, url, head, at };
    if (item !== known) await this.records.change((draft) => {
      const others = draft.items.filter((entry) => entry.jobId !== jobId);
      // Two of one moment: the one that was here first stays first.
      while (others.some((entry) => entry.at === item.at)) item.at++;
      draft.items = [...others, item];
    });
    const turn = this.turns.arrive(`${repository}\n${target}`, item);
    return {
      run: (work) => turn.run(work),
      blocked: () => this.blocked(item),
      prepares: async (yes) => { await this.note(jobId, ({ prepares, ...entry }) => ({ ...entry, ...(yes ? { prepares: prepares ?? this.deps.now() } : {}) })); },
      failed: () => { const last = this.operations.last(jobId); return last?.state === 'failed' && last.sent && last.head === head ? last.detail ?? 'GitHub did not merge it.' : undefined; },
      send: (send, wanted) => this.send(item, send, wanted),
      isMerged: async () => (await this.deps.facts({ url }))?.state === 'merged',
      end: async (why, held) => {
        turn.leave();
        await this.note(jobId, ({ held: _held, why: _why, prepares, ...entry }) => ({ ...entry, ...(held ? { held } : prepares === undefined ? {} : { prepares }), why }));
      }
    };
  }

  private itemOf(jobId: string): MergeItem | undefined { return this.records.read().items.find((entry) => entry.jobId === jobId); }

  /** Only tells, so a merge never fails on it. */
  private async note(jobId: string, change: (item: MergeItem) => MergeItem): Promise<void> {
    const known = this.itemOf(jobId);
    if (!known || JSON.stringify(change(known)) === JSON.stringify(known)) return;
    await this.records.change((draft) => { draft.items = draft.items.map((entry) => entry.jobId === jobId ? change(entry) : entry); }).catch(this.deps.warn(`${jobId} place`));
  }

  private async blocked(item: MergeItem): Promise<string | undefined> {
    const { problem } = this.records.read();
    if (problem) throw new Error(problem);
    for (const entry of this.operations.open((other) => sameTarget(other, item))) {
      if (await this.operations.reconcile(entry) === 'unclear') return entry.jobId === item.jobId ? UNCLEAR : `It waits its turn: GitHub has not said yet what became of the merge of “${this.deps.titleOf(entry.jobId)}”.`;
    }
    const now = this.deps.now();
    const first = this.records.read().items.find((other) => sameTarget(other, item) && before(other, item) && other.prepares !== undefined && now - other.prepares < PREPARES_MS && this.deps.stands(other));
    return first && `It waits its turn: “${this.deps.titleOf(first.jobId)}” is being brought up to date with ${item.target} and goes first.`;
  }

  private async send(item: MergeItem, send: (wanted: () => boolean) => Promise<PrResult>, wanted: () => boolean): Promise<string | undefined> {
    const operation = await this.operations.begin(item);
    let sent = false;
    const result = await send(() => sent = wanted()).catch((error: unknown): PrResult => ({ ok: false, output: error instanceof Error ? error.message : String(error) }));
    this.operations.over(operation.id);
    const unsaved = this.deps.warn(`${item.jobId} merge`);
    // If this can't be saved, it stays open and GitHub is asked about it later.
    if (result.ok) {
      await this.operations.settle(operation.id, { state: 'landed', sent, ...(result.commit ? { landed: result.commit } : {}) }).catch(unsaved);
      return undefined;
    }
    const detail = result.output ?? 'GitHub did not confirm the merge.';
    if (!sent) {
      await this.operations.settle(operation.id, { state: 'failed', detail }).catch(unsaved);
      return detail;
    }
    try {
      await this.operations.settle(operation.id, { state: 'unclear', sent, detail });
      const state = await this.operations.reconcile({ ...operation, detail });
      return state === 'landed' ? undefined : state === 'failed' ? this.operations.last(item.jobId)?.detail ?? detail : UNCLEAR;
    } catch (error) {
      unsaved(error);
      return UNCLEAR;
    }
  }

  /** Jobs that are over give their place away, and those that are gone take their records with them. */
  async tidy(ended: (jobId: string) => boolean, gone: (jobId: string) => boolean): Promise<void> {
    const { items, operations, problem } = this.records.read();
    if (problem || !items.some(({ jobId }) => ended(jobId)) && !operations.some((entry) => entry.settledAt !== undefined && gone(entry.jobId))) return;
    await this.records.change((draft) => {
      draft.items = draft.items.filter(({ jobId }) => !ended(jobId));
      draft.operations = draft.operations.filter((entry) => entry.settledAt === undefined || !gone(entry.jobId));
    });
  }

  /** Undefined as long as it was never on. `waits`: whether this job still asks for that commit to be merged. */
  view(waits: (item: MergeItem) => boolean): MergeQueueView | undefined {
    const { on, items, problem } = this.records.read();
    if (!on) return undefined;
    const line = items.filter(waits).sort((a, b) => before(a, b) ? -1 : 1);
    const inLine = (item: MergeTarget) => line.filter((other) => !other.held && sameTarget(other, item));
    return {
      on, ...(problem ? { problem } : {}),
      waiting: line.map((item) => ({ jobId: item.jobId, target: item.target, ...(item.held ? {} : { place: inLine(item).indexOf(item) + 1 }), ...(item.why ? { why: item.why } : {}) }))
    };
  }
}
