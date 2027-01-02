/**
 * Manual and automatic context compaction controller for SessionManager.
 *
 * The app checks the limit itself between turns, for every harness it can ask. One that also compacts
 * inside a turn (`setAutoCompactionWindow`) is told the same limit, for a single turn that grows past it.
 */
import type { AppSettings, AutoCompactionThreshold, SessionMeta, TranscriptItem, UsageTotals } from '../shared/types';
import {
  autoCompactionThresholdLabel,
  autoCompactionTokenThreshold
} from '../shared/compaction';
import { hasOngoingWork } from '../shared/ongoing';
import type { ActiveSession } from './session-types';
import { errorMessage } from './util/async';

const AUTO_COMPACTION_RETRY_MS = 30_000;
/** How much the context has to grow after a compaction that did not get it below the limit, as a share of that limit. */
const REGROWTH = 0.2;
/** Where a bot's limit goes if the model's own window is no larger. Claude Code keeps 33k of 200k free for the summary itself. */
const BELOW_WINDOW = 0.8;

type TurnStatus = Extract<TranscriptItem, { kind: 'turn' }>['status'];

/** How the context developed since its last compaction. */
interface Growth {
  last?: number;
  /** It was compacted, and no turn has measured since what that left. */
  settling?: boolean;
  /** What the first turn after it measured, or where trying again was given up. */
  floor?: number;
  /** The user has been told that it is still over the limit, or that it failed. */
  told?: boolean;
  failed?: boolean;
  /** How the last turn ended, if one did. */
  turn?: TurnStatus;
}

export interface SessionCompactionHost {
  assertNotControlled(id: string): void;
  isControlled(id: string): boolean;
  getActive(id: string): ActiveSession | undefined;
  getSession(id: string): SessionMeta | undefined;
  settings(): AppSettings;
  /** A bot's own limit. Absent or `app`: the setting. */
  contextLimit?(meta: SessionMeta): AutoCompactionThreshold | 'app' | undefined;
  /** Nothing on its account gets through right now. */
  outOfUsage?(meta: SessionMeta): boolean;
  /** A compaction the app asked for has begun. */
  started?(id: string): void;
  /** A compaction the app asked for is over, so what waited for it may go. */
  settled?(id: string): void;
  note(id: string, text: string, level?: 'info' | 'warn' | 'error'): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

type NativeWindowRequest = { tokens: number | undefined; sequence: number };

export class SessionCompactionController {
  private readonly nativeWindows = new WeakMap<ActiveSession, {
    accepted: NativeWindowRequest;
    lastSent: number;
    optimistic: NativeWindowRequest[];
    /** Settles with the last call, however that went. */
    sending?: Promise<undefined> | undefined;
  }>();
  private readonly growths = new WeakMap<ActiveSession, Growth>();

  constructor(private readonly host: SessionCompactionHost) {}

  private growth(active: ActiveSession): Growth {
    let growth = this.growths.get(active);
    if (!growth) this.growths.set(active, growth = {});
    return growth;
  }

  private threshold(id: string): AutoCompactionThreshold | undefined {
    const meta = this.host.getSession(id);
    const own = meta && this.host.contextLimit?.(meta);
    return own && own !== 'app' ? own : this.host.settings().autoCompactionThreshold;
  }

  /** The size to compact at in tokens, undefined while nobody can say. */
  private limit(meta: SessionMeta, active: ActiveSession, usage: UsageTotals): number | undefined {
    const threshold = this.threshold(meta.id);
    let tokens = threshold && autoCompactionTokenThreshold(threshold, usage);
    if (tokens === undefined) return undefined;
    const own = this.host.contextLimit?.(meta);
    if (own && own !== 'app' && usage.contextWindow && tokens >= usage.contextWindow) tokens = usage.contextWindow * BELOW_WINDOW;
    const { floor } = this.growth(active);
    return Math.round(floor === undefined ? tokens : Math.max(tokens, floor + tokens * REGROWTH));
  }

  private isOver(meta: SessionMeta, active: ActiveSession, usage: UsageTotals): boolean {
    const used = usage.contextTokens;
    const limit = this.limit(meta, active, usage);
    return limit !== undefined && typeof used === 'number' && Number.isFinite(used) && used >= limit;
  }

  /** `interrupted` also as soon as someone stops one. Only a turn that ended well is followed by a compaction of its own accord. */
  turnEnded(active: ActiveSession, status: TurnStatus): void { this.growth(active).turn = status; }

  async compact(id: string): Promise<{ ok: boolean; detail?: string }> {
    this.host.assertNotControlled(id);
    const active = this.host.getActive(id);
    if (!active) return { ok: false, detail: 'Session is not running.' };
    if (active.tearingDown || active.uncertain) return { ok: false, detail: 'Session runtime is stopping or uncertain.' };
    if (!active.adapter.compact) return { ok: false, detail: 'This harness does not support compaction.' };
    if (active.compactionInFlight) return { ok: false, detail: 'Context compaction is already in progress.' };
    const meta = this.host.getSession(id);
    active.autoCompactionThreshold = this.threshold(id);
    if (meta && this.isOver(meta, active, meta.usage)) active.autoCompactionLatched = true;
    this.host.log('info', `[${id}] manual context compaction requested (context ${meta?.usage.contextTokens ?? '?'} tokens)`);
    // A bot would take a turn for its job's report.
    const operation = active.adapter.compact({ quiet: !!meta?.bot });
    active.compactionInFlight = operation;
    this.host.started?.(id);
    try {
      const compacted = await operation;
      if (compacted === false) {
        active.autoCompactionLatched = false;
        active.autoCompactionRetryAt = Date.now() + AUTO_COMPACTION_RETRY_MS;
        this.scheduleRetry(id, active);
        this.host.log('info', `[${id}] compaction skipped: not enough history yet`);
        return { ok: false, detail: 'There is not enough conversation history to compact yet.' };
      }
      this.growth(active).settling = true;
      this.host.log('info', `[${id}] compaction completed`);
      return { ok: true };
    } catch (e) {
      active.autoCompactionLatched = false;
      active.autoCompactionRetryAt = Date.now() + AUTO_COMPACTION_RETRY_MS;
      this.scheduleRetry(id, active);
      this.host.log('warn', `[${id}] compaction failed: ${errorMessage(e)}`);
      throw e;
    } finally {
      this.ended(active, operation);
      this.host.settled?.(id);
    }
  }

  /** However it went: a harness that never said that it stopped doesn't keep the session compacting. */
  private ended(active: ActiveSession, operation: Promise<boolean | void>): void {
    if (active.compactionInFlight !== operation) return;
    active.compactionInFlight = null;
    active.harnessCompacting = false;
  }

  /** Wait until adapter queue bookkeeping has settled, then compact once at a safe idle boundary. */
  scheduleAuto(id: string): void {
    const active = this.host.getActive(id);
    // An engine that compacts itself still needs the window kept in step with the setting, and it
    // has to be told when the user clears the setting, so this cannot be gated on a threshold alone.
    if (!active) return;
    if (!this.threshold(id) && !active.adapter.setAutoCompactionWindow) return;
    queueMicrotask(() => void this.maybeAutoCompact(id));
  }

  /**
   * The last look before a message is handed over. What waited behind a turn never leaves the session idle
   * for long enough, and the limit may have changed, or not have been looked at after a stop or a restart.
   */
  async beforeTurn(id: string): Promise<void> {
    const active = this.host.getActive(id);
    if (!active || !this.threshold(id) && !active.adapter.setAutoCompactionWindow) return;
    await this.nativeWindows.get(active)?.sending;
    await this.maybeAutoCompact(id, true);
  }

  /** Updates latch/retry state when a usage event arrives and triggers native/idle sync. */
  onUsage(meta: SessionMeta, active: ActiveSession | undefined, totals: UsageTotals): void {
    const threshold = this.threshold(meta.id);
    if (active) {
      this.follow(meta, active, totals);
      if (active.autoCompactionThreshold !== threshold) {
        active.autoCompactionThreshold = threshold;
        active.autoCompactionLatched = false;
        this.clearRetry(active);
      }
      if (!this.isOver(meta, active, totals)) {
        active.autoCompactionLatched = false;
        this.clearRetry(active);
      }
    }
    // An engine that compacts itself needs its window before the turn grows, not after it ends.
    if (meta.status === 'idle' || active?.adapter.setAutoCompactionWindow) this.scheduleAuto(meta.id);
  }

  /** Notes what a compaction left, so that one that could not get below the limit is not asked for again and again. */
  private follow(meta: SessionMeta, active: ActiveSession, { contextTokens: now }: UsageTotals): void {
    if (typeof now !== 'number' || !Number.isFinite(now)) return;
    const growth = this.growth(active);
    const { last } = growth;
    growth.last = now;
    // Right after a compaction a harness only estimates it. What it left shows in the next request.
    if (growth.settling && last !== now && meta.status === 'running') {
      delete growth.settling;
      delete growth.floor;
      const limit = this.limit(meta, active, meta.usage);
      growth.floor = now;
      if (limit === undefined || now < limit) delete growth.told;
      else if (!growth.told) {
        growth.told = true;
        this.host.note(meta.id, 'The context is still over its limit after it was compacted. Vocs Code waits until it has grown noticeably before it tries again.', 'warn');
      }
    }
    // Nothing else makes it this much smaller, so the harness did it by itself.
    if (last !== undefined && now < last / 2) growth.settling = true;
  }

  /** The first failure is tried again soon. After another one it waits until the context has grown. */
  private failed(id: string, active: ActiveSession, usage: UsageTotals, text: string, level?: 'warn'): void {
    const growth = this.growth(active);
    active.autoCompactionLatched = false;
    if (growth.turn === 'interrupted') return;
    if (growth.failed) {
      if (usage.contextTokens !== undefined) growth.floor = usage.contextTokens;
      return;
    }
    growth.failed = true;
    this.host.note(id, text, level);
    active.autoCompactionRetryAt = Date.now() + AUTO_COMPACTION_RETRY_MS;
    this.scheduleRetry(id, active);
  }

  clearRetry(active: ActiveSession): void {
    if (active.autoCompactionRetryTimer) clearTimeout(active.autoCompactionRetryTimer);
    active.autoCompactionRetryTimer = null;
    active.autoCompactionRetryAt = 0;
  }

  private scheduleRetry(id: string, active: ActiveSession): void {
    if (!this.threshold(id) || active.autoCompactionRetryTimer) return;
    const delay = Math.max(0, active.autoCompactionRetryAt - Date.now());
    active.autoCompactionRetryTimer = setTimeout(() => {
      active.autoCompactionRetryTimer = null;
      if (this.host.getActive(id) === active) void this.maybeAutoCompact(id);
    }, delay);
    active.autoCompactionRetryTimer.unref?.();
  }

  /**
   * Hand the token window to an engine that compacts itself, and keep the engine's own default when
   * the user has not chosen a threshold. A threshold whose percentage cannot be resolved yet (no
   * reported context window) is not pushed as a clear, which would disable the engine's default.
   * Record the requested window optimistically so usage reports cannot queue it up twice.
   * Track acceptance separately: a rejected call must not restore an older request's guess.
   */
  private async syncNativeAutoCompaction(id: string, active: ActiveSession, tokens: number | undefined): Promise<void> {
    const pushed = active.autoCompactionWindow;
    if (tokens === pushed) return;
    let state = this.nativeWindows.get(active);
    if (!state) {
      state = { accepted: { tokens: pushed, sequence: 0 }, lastSent: 0, optimistic: [] };
      this.nativeWindows.set(active, state);
    }
    const request = { tokens, sequence: ++state.lastSent };
    state.optimistic.push(request);
    active.autoCompactionWindow = tokens;
    try {
      const sent = active.adapter.setAutoCompactionWindow?.(tokens);
      const over = () => undefined;
      state.sending = sent?.then(over, over);
      await sent;
      // Writes take effect in send order, even when replies arrive out of order.
      if (request.sequence > state.accepted.sequence) {
        state.accepted = request;
        // Older pending calls can no longer affect the record, regardless of their outcomes.
        state.optimistic.splice(0, state.optimistic.indexOf(request) + 1);
      }
      this.host.log('info', `[${id}] auto-compaction window ${pushed ?? 'harness default'} → ${tokens ?? 'harness default'}`);
    } catch (e) {
      const index = state.optimistic.indexOf(request);
      if (index >= 0) state.optimistic.splice(index, 1);
      this.host.log('warn', `[${id}] auto-compaction window rejected: ${errorMessage(e)}`);
    } finally {
      const latest = state.optimistic.at(-1);
      active.autoCompactionWindow = (latest ?? state.accepted).tokens;
    }
  }

  private async maybeAutoCompact(id: string, beforeTurn = false): Promise<void> {
    if (this.host.isControlled(id)) return;
    const active = this.host.getActive(id);
    const meta = this.host.getSession(id);
    const threshold = this.threshold(id);
    // A cleared threshold is not a no-op: an engine that was handed a window has to be told.
    if (!active || !meta || active.tearingDown || active.uncertain) return;
    if (active.autoCompactionThreshold !== threshold) {
      active.autoCompactionThreshold = threshold;
      active.autoCompactionLatched = false;
      this.clearRetry(active);
    }
    if (active.adapter.setAutoCompactionWindow) {
      const window = this.limit(meta, active, meta.usage);
      // A percentage whose context window is still unknown is not a clear: wait for the number.
      if (threshold && window === undefined) return;
      await this.syncNativeAutoCompaction(id, active, window);
      if (this.host.getActive(id) !== active || active.tearingDown || active.uncertain || this.host.isControlled(id)) return;
    }
    if (!threshold || !this.isOver(meta, active, meta.usage)) {
      active.autoCompactionLatched = false;
      this.clearRetry(active);
      return;
    }
    const { turn } = this.growth(active);
    if (
      !active.adapter.compact ||
      active.autoCompactionLatched ||
      active.compactionInFlight ||
      active.starting ||
      active.adapter.busy ||
      active.approvals.size > 0 ||
      (meta.status !== 'idle' && meta.status !== 'pr' && meta.status !== 'merged') ||
      // What waits for a bot's session waits in the app and goes out afterwards. Elsewhere the harness holds it, and goes on by itself.
      (!meta.bot && (meta.queued ?? 0) > 0) ||
      this.host.outOfUsage?.(meta) ||
      // A review is one answer, and nothing follows it.
      meta.bot?.role === 'review' ||
      // Someone stopped it, or it failed: nothing starts there until somebody writes. An agent whose work goes on in the background carries on by itself.
      (!beforeTurn && ((turn !== undefined && turn !== 'completed') || hasOngoingWork(meta)))
    ) {
      return;
    }
    if (Date.now() < active.autoCompactionRetryAt) {
      this.scheduleRetry(id, active);
      return;
    }
    active.autoCompactionLatched = true;
    this.host.note(id, `Automatic context compaction requested at ${autoCompactionThresholdLabel(threshold)}.`);
    const operation = active.adapter.compact({ quiet: true });
    active.compactionInFlight = operation;
    this.host.started?.(id);
    try {
      const compacted = await operation;
      if (this.host.getActive(id) !== active || active.tearingDown) return;
      if (compacted === false) this.failed(id, active, meta.usage, 'Automatic context compaction is waiting for more conversation history.');
      else {
        const growth = this.growth(active);
        growth.settling = true;
        delete growth.failed;
      }
    } catch (e) {
      if (this.host.getActive(id) !== active || active.tearingDown) return;
      const message = errorMessage(e);
      this.host.log('warn', `[${id}] automatic compaction failed: ${message}`);
      this.failed(id, active, meta.usage, `Automatic context compaction failed: ${message}`, 'warn');
    } finally {
      this.ended(active, operation);
      this.host.settled?.(id);
    }
  }
}
