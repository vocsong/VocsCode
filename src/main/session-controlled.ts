/**
 * Exclusive controlled session creation and turn execution controller for SessionManager.
 *
 * Owns idempotent controlled creation reservations, single-runtime fenced controlled turns,
 * terminal persistence barriers, write failure tracking, and controlled event observation.
 */
import { createHash } from 'node:crypto';
import type {
  CreateSessionRequest,
  SessionEvent,
  SessionEventEnvelope,
  SessionMeta,
  UserInput
} from '../shared/types';
import { assertRunnableHarness } from '../shared/harness-meta';
import type {
  ActiveSession,
  ControlledTurn,
  ControlledTurnResult,
  SessionActivity,
  SessionManagerDeps
} from './session-types';
import { deferred, errorMessage, shortId } from './util/async';

/** A controlled turn's authorization was withdrawn before its runtime started: not a harness fault. */
export class ControlledStartRefused extends Error {}

export interface ControlledTurnHooks {
  operationId: string;
  inputId: string;
  beforeStart: () => Promise<void>;
  startAllowed: () => void;
  beforeDispatch: () => Promise<void>;
}

export interface SessionControlledHost {
  store: SessionManagerDeps['store'];
  getSession(id: string): SessionMeta | undefined;
  getActive(id: string): ActiveSession | undefined;
  hasRetiring(id: string): boolean;
  activity(id: string): SessionActivity;
  assertNotControlled(id: string): void;
  hasConfigDispatch(id: string): boolean;
  isFastModeUpdating(id: string): boolean;
  createSessionWithId(
    req: CreateSessionRequest,
    id: string,
    controlCreation: NonNullable<SessionMeta['controlCreation']>,
    confineTo: string
  ): Promise<SessionMeta>;
  acquireTurnLease(meta: SessionMeta): Promise<void>;
  releaseLease(id: string, reason: string): void;
  ensureActive(id: string): Promise<ActiveSession>;
  disposeRuntime(id: string, active: ActiveSession, status?: 'idle' | 'stopped' | 'error'): Promise<void>;
  cancelApprovals(id: string, active: ActiveSession, note: string): void;
  cancelPersist(id: string): void;
  preparePreamble(id: string, input: UserInput): Promise<UserInput>;
  consumePreamble(id: string): Promise<void>;
  flushLive(id: string, active: ActiveSession, settle?: boolean): Promise<void>;
  emit(sessionId: string, event: SessionEvent): void;
}

export class SessionControlledController {
  /** Reserved synchronously, including preparation and the terminal persistence barrier. */
  private readonly turns = new Map<string, ControlledTurn>();
  private readonly creations = new Map<string, { hash: string; promise: Promise<SessionMeta> }>();
  /** A controlled runtime is never reused: late events cannot become another operation's reply. */
  private readonly fencedRuntimes = new WeakSet<ActiveSession>();

  constructor(private readonly host: SessionControlledHost) {}

  has(id: string): boolean {
    return this.turns.has(id);
  }

  get(id: string): ControlledTurn | undefined {
    return this.turns.get(id);
  }

  ids(): IterableIterator<string> {
    return this.turns.keys();
  }

  isFenced(active: ActiveSession): boolean {
    return this.fencedRuntimes.has(active);
  }

  attachRuntime(id: string, active: ActiveSession): void {
    const turn = this.turns.get(id);
    if (turn) turn.runtime = active;
  }

  assertStartAllowed(id: string, active: ActiveSession): void {
    const turn = this.turns.get(id);
    if (turn?.runtime === active) {
      try {
        turn.startAllowed();
      } catch (error) {
        throw new ControlledStartRefused(errorMessage(error));
      }
    }
  }

  cancel(id: string): void {
    const turn = this.turns.get(id);
    if (turn) turn.canceled = true;
  }

  cancelAndAbort(id: string): void {
    const turn = this.turns.get(id);
    if (turn) {
      turn.canceled = true;
      turn.uncertain = true;
      this.endControlled(turn, 'unknown');
    }
  }

  envelopeControl(id: string): SessionEventEnvelope['control'] | undefined {
    const lease = this.turns.get(id);
    if (!lease?.dispatched) return undefined;
    return {
      operationId: lease.operationId,
      inputId: lease.inputId,
      runtimeId: lease.runtimeId,
      ...(lease.turnId ? { turnId: lease.turnId } : {})
    };
  }

  /** Host-only identity, allocated before worktree effects. The journal owns crash reconciliation;
   * an absent session after a crash is not permission to replay an uncertain creation. A worktree is
   * created only with every write confined to `confineTo`, the enrolled project. */
  async createControlled(req: CreateSessionRequest, operationId: string, confineTo: string): Promise<SessionMeta> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)) throw new Error('Invalid control operation ID');
    if (req.initialPrompt !== undefined || req.initialImages !== undefined || req.initialFiles !== undefined || req.goal !== undefined) {
      throw new Error('Controlled creation cannot dispatch initial input or goals');
    }
    operationId = operationId.toLowerCase();
    const id = `s_control_${operationId.replaceAll('-', '')}`;
    const request = structuredClone(req);
    const canonical = JSON.stringify(request, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value
    );
    const requestHash = createHash('sha256').update(canonical).digest('hex');
    const pending = this.creations.get(id);
    if (pending && pending.hash !== requestHash) throw new Error('Control creation payload conflicts with this operation');
    const existing = this.host.getSession(id);
    if (existing) {
      if (existing.controlCreation?.operationId !== operationId || existing.controlCreation.requestHash !== requestHash) {
        throw new Error('Control creation identity conflicts with an existing session');
      }
      await this.host.store.upsert(existing);
      return existing;
    }
    if (pending) return pending.promise;
    const promise = Promise.resolve().then(() => this.host.createSessionWithId(request, id, { operationId, requestHash }, confineTo));
    // Keep a failed attempt too: it may have created a worktree before the session write failed.
    this.creations.set(id, { hash: requestHash, promise });
    return promise;
  }

  /** Internal desktop boundary, not a generic IPC method. Each admission gets a fresh runtime:
   * the normalized protocol has a running transition and terminal turn item, not a provider turn
   * ID on every delta. Reusing an earlier runtime would misattribute its late terminal events. */
  async runControlled(id: string, input: { text: string }, control: ControlledTurnHooks): Promise<ControlledTurnResult> {
    this.host.assertNotControlled(id);
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (meta.config.harness === 'antigravity') throw new Error('Antigravity sessions are driven by direct user prompts.');
    assertRunnableHarness(meta.config.harness);
    if (!input.text.trim() || /^\s*\//.test(input.text)) throw new Error('Controlled input must be a nonempty text turn, not a harness command');
    if (!control.operationId || !/^[A-Za-z0-9_-]+$/.test(control.inputId)) throw new Error('Invalid control identity');
    const previous = this.host.getActive(id);
    const activity = this.host.activity(id);
    if (
      meta.archived ||
      meta.goal?.status === 'active' ||
      meta.nativeGoal ||
      previous?.goalContinuationTimer ||
      previous?.pendingGoalKickoff ||
      this.host.hasConfigDispatch(id) ||
      this.host.isFastModeUpdating(id) ||
      previous?.starting ||
      activity.turn ||
      activity.tools ||
      activity.nativeChildren ||
      activity.approvals ||
      activity.queued ||
      activity.tearingDown ||
      activity.uncertain ||
      previous?.adapter.workspaceWriterState?.() === 'active' ||
      meta.status === 'starting' ||
      meta.status === 'awaiting' ||
      (meta.status === 'running' && !activity.compacting)
    ) {
      throw new Error('Session is busy or its activity is unproven');
    }
    const lease: ControlledTurn = {
      operationId: control.operationId,
      inputId: control.inputId,
      runtimeId: shortId('runtime_'),
      dispatched: false,
      started: false,
      canceled: false,
      uncertain: false,
      outputIds: new Set(),
      ended: deferred<void>(),
      writes: new Set(),
      writeFailed: false,
      startAllowed: control.startAllowed
    };
    // This reservation precedes the very first await; ordinary send/steer/queue cannot slip in.
    this.turns.set(id, lease);
    // The configuration a runtime would start with. The reservation refuses desktop edits; this
    // also catches any other path, so the authorization below stays about what actually starts.
    const authorized = (m: SessionMeta | undefined) => m && JSON.stringify([m.cwd, m.config.projectRoot, m.config.harness, m.config.permissionMode]);
    const reserved = authorized(meta);
    // True only between start authorization and runtime construction: the window startAllowed guards.
    let startAuthorized = false;
    const assertCurrent = () => {
      if (lease.canceled || this.turns.get(id) !== lease) throw new Error('Controlled turn was canceled before dispatch');
      if (lease.uncertain) throw new Error('Controlled runtime activity is unproven');
      if (lease.runtime && (this.host.getActive(id) !== lease.runtime || lease.runtime.tearingDown || lease.runtime.uncertain)) {
        throw new Error('Controlled runtime is no longer current');
      }
      if (authorized(this.host.getSession(id)) !== reserved) throw new Error('Controlled session configuration changed');
      if (startAuthorized) lease.startAllowed();
    };
    try {
      if (previous?.compactionInFlight) await previous.compactionInFlight;
      assertCurrent();
      if (previous) {
        this.fencedRuntimes.add(previous);
        await this.host.disposeRuntime(id, previous, 'idle');
        if (this.host.hasRetiring(id) || this.host.activity(id).uncertain) throw new Error('Previous runtime disposal is unproven');
      }
      assertCurrent();
      const existingItems = await this.host.store.readTranscript(id);
      if (existingItems.some((item) => item.id === control.inputId)) throw new Error('Controlled input identity is already present');
      // Authorize the reserved configuration last before a runtime is constructed. Starting one can
      // spawn CLI and MCP processes, so the dispatch check below cannot be the first gate; the
      // synchronous check repeats immediately before the adapter starts (see ensureActive).
      await control.beforeStart();
      startAuthorized = true;
      assertCurrent();
      await this.host.acquireTurnLease(meta);
      const active = await this.host.ensureActive(id).finally(() => {
        startAuthorized = false;
      });
      assertCurrent();
      if (active.compactionInFlight) await active.compactionInFlight;
      assertCurrent();
      if (
        active.adapter.busy ||
        active.turnPending ||
        active.approvals.size ||
        meta.queued ||
        this.host.getSession(id)?.goal?.status === 'active' ||
        [...active.nativeChildren.values()].some((child) => child.running) ||
        active.adapter.workspaceWriterState?.() === 'unknown'
      ) {
        throw new Error('Controlled runtime is not idle');
      }
      const prepared = await this.host.preparePreamble(id, { text: input.text, transcriptItemId: control.inputId });
      assertCurrent();
      this.host.emit(id, { type: 'item.upsert', item: { id: control.inputId, kind: 'user', ts: Date.now(), text: input.text } });
      await this.controlledBarrier(id, lease);
      let accepted = Promise.resolve();
      const dispatch = async () => {
        assertCurrent();
        // Nothing asynchronous belongs between this grant/intent recheck and adapter dispatch.
        await control.beforeDispatch();
        assertCurrent();
        if (
          active.adapter.busy ||
          active.turnPending ||
          active.approvals.size ||
          meta.queued ||
          [...active.nativeChildren.values()].some((child) => child.running) ||
          active.adapter.workspaceWriterState?.() === 'unknown'
        ) {
          throw new Error('Controlled runtime became busy before dispatch');
        }
        lease.dispatched = true;
        active.turnPending = Symbol();
        try {
          accepted = Promise.resolve(active.adapter.send(prepared)).catch(() => {
            if (this.turns.get(id) !== lease) return;
            lease.uncertain = true;
            this.endControlled(lease, 'unknown');
          });
        } catch {
          lease.uncertain = true;
          this.endControlled(lease, 'unknown');
        }
      };
      await dispatch();
      // Acceptance is deliberately not completion. Only this runtime's normalized events end it.
      await lease.ended.promise;
      // Some adapters save provider history after emitting their terminal event. Do not fence those
      // writes on the normal completion path; an explicit Stop still need not await a hung send.
      if (lease.turnId && !lease.canceled) await accepted;
      await this.host.consumePreamble(id);
      const state = this.host.activity(id);
      // Missing writer tracking cannot certify the absence of child work. This is evidence about
      // an ordinary turn, not adapter certification or proof of tests mentioned in assistant prose.
      if (
        active.adapter.workspaceWriterState?.() !== 'quiescent' ||
        state.nativeChildren ||
        state.tools ||
        state.approvals ||
        meta.queued ||
        state.uncertain
      ) {
        lease.uncertain = true;
      }
      this.fencedRuntimes.add(active);
      await this.host.disposeRuntime(id, active, 'idle');
      if (this.host.hasRetiring(id)) lease.uncertain = true;
      await this.host.flushLive(id, active, true);
      await this.controlledBarrier(id, lease);
      return {
        outcome: lease.uncertain ? 'unknown' : lease.terminal ?? 'unknown',
        inputId: lease.inputId,
        runtimeId: lease.runtimeId,
        ...(lease.turnId ? { turnId: lease.turnId } : {}),
        outputIds: [...lease.outputIds]
      };
    } finally {
      this.host.releaseLease(id, 'controlled_end');
      if (lease.runtime) {
        this.fencedRuntimes.add(lease.runtime);
        if (this.host.getActive(id) === lease.runtime) await this.host.disposeRuntime(id, lease.runtime, 'idle');
      }
      if (this.turns.get(id) === lease) this.turns.delete(id);
    }
  }

  /** Never interrupts a later desktop turn, even while this operation's result is being saved. */
  async interruptControlled(id: string, operationId: string): Promise<void> {
    const lease = this.turns.get(id);
    if (!lease || lease.operationId !== operationId || lease.terminal) throw new Error('Controlled operation is no longer active');
    const active = lease.runtime;
    if (active && this.host.getActive(id) !== active) throw new Error('Controlled runtime is no longer current');
    lease.canceled = true;
    if (!lease.dispatched || !active) return;
    this.host.cancelApprovals(id, active, 'Interrupted');
    try {
      await active.adapter.interrupt();
    } finally {
      // An interrupt ACK without a normalized terminal event proves no terminal disposition.
      if (!lease.terminal) {
        lease.uncertain = true;
        this.endControlled(lease, 'unknown');
      }
    }
  }

  private endControlled(lease: ControlledTurn, outcome: ControlledTurnResult['outcome']): void {
    if (lease.terminal) return;
    lease.terminal = outcome;
    lease.ended.resolve();
  }

  observe(id: string, runtime: ActiveSession, event: SessionEvent): void {
    const lease = this.turns.get(id);
    if (!lease || lease.runtime !== runtime) return;
    if (!lease.dispatched) {
      if (
        (event.type === 'status' && event.status === 'running') ||
        event.type === 'subagent.run' ||
        (event.type === 'item.upsert' && ['assistant', 'tool', 'turn'].includes(event.item.kind))
      ) {
        lease.uncertain = true;
      }
      return;
    }
    if (event.type === 'status' && event.status === 'running') {
      if (lease.terminal) lease.uncertain = true;
      lease.started = true;
    }
    if (event.type === 'item.upsert') {
      const item = event.item;
      if (item.kind === 'turn') {
        if (!lease.started || (lease.turnId && lease.turnId !== item.id)) lease.uncertain = true;
        lease.turnId ??= item.id;
        this.endControlled(lease, item.status === 'completed' ? 'succeeded' : item.status);
      } else if (item.kind !== 'user') {
        lease.outputIds.add(item.id);
        // A delegation tool without a matching run lifecycle is untracked, even if its tool card
        // says done. Its parent turn ending says nothing about that child.
        if (item.kind === 'tool' && (item.hint === 'agent' || item.runId) && (!item.runId || !runtime.nativeChildren.has(item.runId))) {
          lease.uncertain = true;
        }
      } else if (item.id !== lease.inputId) {
        lease.uncertain = true;
      }
    }
    if (event.type === 'subagent' && !runtime.nativeChildren.has(event.completion.agentId)) lease.uncertain = true;
    if (event.type === 'subagent.run') {
      const previous = runtime.nativeChildren.get(event.run.runId);
      if (
        !['running', 'completed', 'error', 'stopped', 'interrupted'].includes(event.run.status) ||
        (event.run.status !== 'running' && (!previous || previous.startedAt !== event.run.startedAt))
      ) {
        lease.uncertain = true;
      }
    }
    if ((event.type === 'status' && (event.status === 'stopped' || event.status === 'error')) || (event.type === 'error' && event.fatal)) {
      lease.uncertain = true;
      this.endControlled(lease, 'unknown');
    }
  }

  /** Keep rejection evidence even though ordinary UI appends intentionally log and recover. */
  trackWrite(id: string, write: Promise<void>): Promise<void> {
    const lease = this.turns.get(id);
    if (lease) {
      const observed = write.then(
        () => undefined,
        () => {
          lease.writeFailed = true;
        }
      );
      lease.writes.add(observed);
      void observed.then(() => lease.writes.delete(observed));
    }
    return write;
  }

  private async controlledBarrier(id: string, lease: ControlledTurn): Promise<void> {
    this.host.cancelPersist(id);
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Controlled session disappeared');
    while (lease.writes.size) await Promise.all([...lease.writes]);
    if (lease.writeFailed) throw new Error('Controlled turn persistence failed');
    await this.trackWrite(id, this.host.store.commitTranscript(id, [...(lease.runtime?.liveItems.values() ?? [])]));
    await this.trackWrite(id, this.host.store.upsert(meta));
    while (lease.writes.size) await Promise.all([...lease.writes]);
    if (lease.writeFailed) throw new Error('Controlled turn persistence failed');
  }
}
