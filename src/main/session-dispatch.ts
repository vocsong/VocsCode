/**
 * Turn dispatch, Shared skill admission, routine/bot delivery, bot held-message queueing,
 * and edit-and-resend rewind controller for SessionManager.
 */
import type {
  SessionEvent,
  SessionMeta,
  TranscriptItem,
  UserInput
} from '../shared/types';
import { HARNESS_BY_ID, assertRunnableHarness } from '../shared/harness-meta';
import { hasOngoingWork } from '../shared/ongoing';
import type { Routine } from '../shared/routines';
import { isSharedSkillCommand, parseSharedSkillCommand, sharedSkillSupported } from '../shared/shared-skills';
import { promptWithFiles, retainMessageFiles } from './message-files';
import type { RoutineDelivery, RoutineSessionState } from './routines/scheduler';
import { titleFromPrompt } from './session-title';
import {
  isPlaceholderTitle,
  measureUserInput,
  type ActiveSession,
  type SessionActivity,
  type SessionManagerDeps,
  type SessionSendSource,
  type SharedSkillResolver
} from './session-types';
import { errorMessage, shortId } from './util/async';

/** A message for a bot's session that waits for a turn of its own. */
interface HeldMessage {
  item: string;
  send: () => Promise<void>;
  /** The turn under way ends for it. */
  urgent: boolean;
}

/** A host-authored turn on its way. `handOff` names the transcript item it went out as. */
export type HostDelivery = { signal: AbortSignal; handOff(item: string): void };
type HostReceipt = {
  item: Pick<Extract<TranscriptItem, { kind: 'user' }>, 'routine' | 'bot'>;
  label: string;
  delivery?: HostDelivery;
};
interface RoutineAdmission {
  handOff?: () => void;
  check(): void;
  record(): void;
  reportFailure(error: unknown): void;
}
interface SharedSkillAdmission {
  assertCurrent(): void;
  beforeSend(): Promise<void>;
  record(active: ActiveSession): void;
}

export interface SessionDispatchHost {
  store: SessionManagerDeps['store'];
  analytics: SessionManagerDeps['analytics'];
  routines: SessionManagerDeps['routines'];
  bots: SessionManagerDeps['bots'];
  getSession(id: string): SessionMeta | undefined;
  getActive(id: string): ActiveSession | undefined;
  hasRetiring(id: string): boolean;
  activity(id: string): SessionActivity;
  configDispatchCount(id: string): number;
  isControlled(id: string): boolean;
  isHousekeeping(id: string): boolean;
  isSwitchingHarness(id: string): boolean;
  isFastModeUpdating(id: string): boolean;
  isAntigravityModeUpdating(id: string): boolean;
  hasUnprovenDisposal(id: string): boolean;
  assertNotControlled(id: string): void;
  assertNotSwitchingHarness(id: string): void;
  assertNoReview(id: string): void;
  withoutControlled<T>(id: string, operation: () => Promise<T>): Promise<T>;
  withConfigDispatch<T>(id: string, operation: () => Promise<T>): Promise<T>;
  acquireTurnLeaseSync(meta: SessionMeta, override?: boolean): void;
  acquireTurnLease(meta: SessionMeta, override?: boolean): Promise<void>;
  releaseLeaseIfIdle(id: string, reason: string, allowPending?: boolean): void;
  compactBeforeTurn(id: string): Promise<void>;
  ensureActive(id: string, beforeStart?: () => void): Promise<ActiveSession>;
  stopOrdinary(id: string): Promise<void>;
  interrupt(id: string): Promise<void>;
  cancelApprovals(id: string, active: ActiveSession, note: string): void;
  preparePreamble(id: string, input: UserInput): Promise<UserInput>;
  consumePreamble(id: string, source?: 'shared-skill'): Promise<void>;
  preserveUserInputs(meta: SessionMeta, items: TranscriptItem[]): Promise<void>;
  resetStreamCheckpoints(active: ActiveSession): void;
  resetMergeState(meta: SessionMeta, active: ActiveSession): void;
  transcript(id: string): Promise<TranscriptItem[]>;
  scheduleLlmTitle(id: string, source: { prompt: string }): void;
  schedulePersist(meta: SessionMeta): void;
  pushSessions(): void;
  note(id: string, text: string, level?: 'info' | 'warn' | 'error'): void;
  emit(sessionId: string, event: SessionEvent): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
}

export class SessionDispatchController {
  /** Messages for a bot's session that came during a turn. Each starts a turn of its own once that one is over. */
  private readonly held = new Map<string, HeldMessage[]>();
  /** The user's own messages that are in the transcript, but not with the harness yet. */
  private readonly unsent = new Map<string, Set<string>>();
  /** Occupies ordinary admission even before an idle runtime has been started. */
  private readonly sharedSkillAdmissions = new Map<string, { canceled: boolean }>();

  constructor(private readonly host: SessionDispatchHost) {}

  heldCount(id: string): number {
    return this.held.get(id)?.length ?? 0;
  }

  hasHeld(id: string): boolean {
    return this.heldCount(id) > 0;
  }

  hasUnsent(id: string): boolean {
    return !!this.unsent.get(id)?.size;
  }

  private markUnsent(id: string, item: string): void {
    const unsent = this.unsent.get(id);
    if (unsent) unsent.add(item);
    else this.unsent.set(id, new Set([item]));
  }

  private clearUnsent(id: string, item: string): void {
    const unsent = this.unsent.get(id);
    if (unsent?.delete(item) && !unsent.size) this.unsent.delete(id);
  }

  clearAllHeld(): void {
    this.unsent.clear();
    this.held.clear();
  }

  hasSharedSkillAdmission(id: string): boolean {
    return this.sharedSkillAdmissions.has(id);
  }

  sharedSkillIds(): IterableIterator<string> {
    return this.sharedSkillAdmissions.keys();
  }

  cancelSharedSkill(id: string): void {
    const skill = this.sharedSkillAdmissions.get(id);
    if (skill) skill.canceled = true;
  }

  send(id: string, input: UserInput): Promise<void> {
    return this.sendAs(id, input, 'user');
  }

  /** Explicit desktop-owner invocation. Reserve the turn before any filesystem wait. */
  sendSharedSkill(id: string, text: string, resolve: SharedSkillResolver, expected?: string): Promise<void> {
    return this.dispatchSharedSkill(id, text, resolve, expected);
  }

  async dispatchSharedSkill(
    id: string,
    text: string,
    resolve: SharedSkillResolver,
    expected?: string,
    onRecorded?: () => void
  ): Promise<void> {
    const command = parseSharedSkillCommand(text);
    if (!command) throw new Error('Use /skill <name> [task].');
    this.host.assertNotControlled(id);
    const session = this.host.getSession(id);
    if (!session) throw new Error('Session not found');
    if (!sharedSkillSupported(session.config.harness)) throw new Error('This harness does not support Shared skills.');
    if (session.bot) throw new Error('Shared skills are not available in a bot’s sessions.');
    const identity = (m: SessionMeta) => JSON.stringify([m.cwd, m.config.projectRoot, m.config.harness, m.config.permissionMode]);
    const original = identity(session);
    const assertIdle = () => {
      const active = this.host.getActive(id);
      if (
        this.host.getSession(id) !== session ||
        identity(session) !== original ||
        this.host.isHousekeeping(id) ||
        session.archived ||
        session.controlCreation ||
        session.goal?.status === 'active' ||
        session.nativeGoal ||
        active?.pendingGoalKickoff ||
        active?.goalContinuationTimer ||
        active?.deferredGoalContinuation ||
        active?.sharedSkillTurn ||
        hasOngoingWork(session) ||
        this.host.isAntigravityModeUpdating(id) ||
        this.host.isFastModeUpdating(id) ||
        !this.host.activity(id).quiescent ||
        ['starting', 'running', 'awaiting'].includes(session.status)
      ) {
        throw new Error('Shared skills require an idle desktop session with no active Goal.');
      }
    };
    if (this.host.configDispatchCount(id) > 0) throw new Error('Wait for the current session operation to finish.');
    assertIdle();
    const lease = { canceled: false };
    this.sharedSkillAdmissions.set(id, lease);
    const assertCurrent = () => {
      if (lease.canceled) throw new Error('Shared skill stopped before sending.');
      assertIdle();
    };
    try {
      const { receipt, content } = await resolve(command.name);
      if (expected && receipt.revision !== expected) throw new Error('The selected Shared skill revision changed. Select it again before sending.');
      assertCurrent();
      await this.host.acquireTurnLease(session);
      const itemId = shortId('u_');
      try {
        await this.dispatchInput(
          id,
          {
            text: `Shared skill instructions (${receipt.name}):\n\n${content}\n\nUser's task:\n${command.args || '(No additional task specified.)'}`,
            mode: 'now',
            transcriptItemId: itemId
          },
          {
            assertCurrent,
            beforeSend: async () => {
              assertCurrent();
              // Recheck review and file identity after startup/preamble, but send the original
              // captured body, not a harness-native lookup (which may be repo-first).
              if ((await resolve(command.name)).receipt.revision !== receipt.revision) {
                throw new Error('Shared skill changed before sending. Review it and send again.');
              }
              assertCurrent();
            },
            record: (active) => {
              active.sharedSkillTurn = true;
              const ts = Date.now();
              this.host.emit(id, {
                type: 'item.upsert',
                item: { id: itemId, kind: 'user', ts, text, queuedAs: 'now', sharedSkill: receipt, userInput: measureUserInput(id, text) }
              });
              onRecorded?.();
              this.recordDirectUserActivity(session, ts);
              this.host.schedulePersist(session);
              this.host.pushSessions();
            }
          }
        );
      } catch (error) {
        this.host.releaseLeaseIfIdle(id, 'shared_skill_failed');
        throw error;
      }
    } finally {
      this.sharedSkillAdmissions.delete(id);
    }
  }

  routineState(id: string, source: 'routine' | 'bot' = 'routine'): RoutineSessionState {
    return this.routineStateDuringDispatch(id, 0, source);
  }

  private routineStateDuringDispatch(id: string, ownDispatches: number, source: SessionSendSource): RoutineSessionState {
    const meta = this.host.getSession(id);
    if (!meta || meta.archived) return 'missing';
    if (meta.config.harness === 'native' || meta.config.harness === 'cursor') return 'unsupported';
    if (meta.config.harness === 'antigravity' && !(source === 'bot' && meta.bot?.role === 'job')) return 'unsupported';
    const active = this.host.getActive(id);
    if (
      meta.status === 'awaiting' ||
      active?.approvals.size ||
      meta.goal?.status === 'active' ||
      meta.nativeGoal ||
      meta.controlCreation ||
      this.host.isControlled(id) ||
      active?.pendingGoalKickoff ||
      active?.goalContinuationTimer ||
      active?.deferredGoalContinuation ||
      active?.sharedSkillTurn ||
      this.sharedSkillAdmissions.has(id) ||
      active?.compactionInFlight ||
      active?.tearingDown ||
      active?.uncertain ||
      this.host.isHousekeeping(id) ||
      this.host.isSwitchingHarness(id) ||
      this.host.isFastModeUpdating(id) ||
      this.host.isAntigravityModeUpdating(id) ||
      this.host.hasRetiring(id) ||
      this.host.hasUnprovenDisposal(id) ||
      this.host.configDispatchCount(id) > ownDispatches
    ) {
      return 'blocked';
    }
    if (!active) return 'stopped';
    // A message being let through now doesn't wait for the ones behind it.
    const queued = meta.bot && ownDispatches ? 0 : meta.queued;
    if (active.starting || active.adapter.busy || active.turnPending || queued || meta.status === 'running' || meta.status === 'starting') {
      // Codex exec rejects busy sends despite advertising queue support in harness metadata.
      return active.adapter.id === 'codex-exec' || !HARNESS_BY_ID[meta.config.harness].capabilities.queue ? 'blocked' : 'busy';
    }
    return 'idle';
  }

  /** Whether what blocks it is over by itself in a moment: compaction, an operation under way, a runtime going away. */
  isPassing(id: string): boolean {
    const active = this.host.getActive(id);
    return (
      !!active?.compactionInFlight ||
      !!active?.tearingDown ||
      this.host.hasRetiring(id) ||
      this.host.configDispatchCount(id) > 0 ||
      this.host.isFastModeUpdating(id)
    );
  }

  async deliverRoutine(id: string, routine: Pick<Routine, 'id' | 'name' | 'prompt'>, mode: 'now' | 'queue', delivery?: RoutineDelivery): Promise<void> {
    delivery?.signal.throwIfAborted();
    const receipt = { item: { routine: { id: routine.id, name: routine.name } }, label: `Routine "${routine.name}"`, delivery };
    this.assertRoutineDispatch(id, mode, 0, 'routine');
    await this.sendAs(id, { text: routine.prompt, mode }, 'routine', routine.prompt, receipt);
  }

  /** A turn a bot authored, admitted like a routine: never spliced into a turn or an approval. */
  async deliverBot(
    id: string,
    text: string,
    bot: NonNullable<Extract<TranscriptItem, { kind: 'user' }>['bot']>,
    mode: 'now' | 'queue',
    delivery?: HostDelivery
  ): Promise<void> {
    delivery?.signal.throwIfAborted();
    this.assertRoutineDispatch(id, mode, 0, 'bot');
    await this.sendAs(id, { text, mode }, 'bot', text, { item: { bot }, label: `${bot.name}'s message`, delivery });
  }

  private assertRoutineDispatch(id: string, mode: UserInput['mode'], ownDispatches: number, source: SessionSendSource): void {
    const state = this.routineStateDuringDispatch(id, ownDispatches, source);
    if (state === 'missing') throw new Error('Session not found or archived.');
    if (state === 'unsupported' || state === 'blocked' || (state === 'busy' && mode !== 'queue')) {
      throw new Error('The session no longer accepts this message.');
    }
  }

  reportRoutineIdle(id: string): void {
    void this.host.routines?.onSessionIdle(id).catch((error) => this.host.log('warn', `[${id}] could not clear pending routines: ${errorMessage(error)}`));
  }

  /**
   * `source` is host provenance, never supplied by a renderer or model. A host-authored send is not a user
   * action: it confers no new authority and must not affect user recency.
   */
  sendAs(id: string, input: UserInput, source: SessionSendSource, originalText = input.text, receipt?: HostReceipt): Promise<void> {
    return this.host.withoutControlled(id, () => this.sendUncontrolled(id, input, source, originalText, receipt));
  }

  private async sendUncontrolled(
    id: string,
    input: UserInput,
    source: SessionSendSource,
    originalText: string,
    receipt?: HostReceipt
  ): Promise<void> {
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (source !== 'bot') this.host.assertNoReview(id);
    // Cleanup can remove the worktree while its transcript is still open. Reject before
    // recording input so the composer keeps the draft and no harness starts in a stale cwd.
    if (meta.archived && meta.bot?.role === 'job') {
      throw new Error('This job is archived. Its working folder may have been removed. Start a new job from the bot chat and paste your message there.');
    }
    assertRunnableHarness(meta.config.harness);
    const antigravityJob = meta.config.harness === 'antigravity' && source === 'bot' && meta.bot?.role === 'job';
    if (meta.config.harness === 'antigravity' && !antigravityJob && source !== 'user') {
      throw new Error('Antigravity requires direct user prompts or a bot job.');
    }
    if (this.host.getActive(id)?.sharedSkillTurn) throw new Error('Wait for the Shared skill turn to end before sending another message.');
    if (this.host.isFastModeUpdating(id)) throw new Error('Wait for the Fast mode update to finish.');
    // Enforce single-writer canonical `cwd` lease synchronously before recording user input or
    // starting a harness, keeping the no-attachment path synchronous until dispatch.
    this.host.acquireTurnLeaseSync(meta, input.overrideWriterLease);
    const itemId = shortId('u_');
    if (source === 'user') this.host.bots?.typed(meta, { item: itemId, text: input.text });
    const files = input.files?.length
      ? await retainMessageFiles(this.host.store.sessionDir(id), input.files).catch((error: unknown) => {
          this.host.bots?.undelivered(meta, itemId);
          this.host.releaseLeaseIfIdle(id, 'attachments_failed');
          throw error;
        })
      : [];
    // Size and shape only: the prompt itself belongs to the transcript, not the log.
    this.host.log(
      'debug',
      `[${id}] user input: ${input.text.length} chars${input.images?.length ? `, ${input.images.length} image(s)` : ''}${files.length ? `, ${files.length} file(s)` : ''}${input.mode ? `, mode=${input.mode}` : ''}`
    );
    const userItem: TranscriptItem = {
      id: itemId,
      kind: 'user',
      ts: Date.now(),
      text: input.text,
      images: input.images,
      files: files.length ? files : undefined,
      queuedAs: input.mode,
      userInput: source === 'user' ? measureUserInput(id, originalText) : undefined,
      ...receipt?.item
    };
    const running = this.host.getActive(id);
    // A bot's sessions take one message at a time, each as a turn of its own. Handed to a harness in the
    // middle of a turn, nobody could tell when it is read, on whose authority, or whether the session is
    // free: until a turn that starts by itself says its first word, it looks like nothing is going on.
    const waits =
      !!meta.bot &&
      // Counting this one: another is on its way there already, or being stopped.
      (this.host.configDispatchCount(id) > 1 ||
        !!this.held.get(id)?.length ||
        (!!running && (!!running.starting || running.adapter.busy || !!running.turnPending)));
    const mode = waits ? 'now' : input.mode;
    const urgent = input.mode === 'steer';
    if (receipt) {
      // Antigravity ACP has no appInstructions channel. Keep job rules out of the visible receipt.
      const rules = antigravityJob ? this.host.bots?.instructions(meta) : undefined;
      const text = rules ? `${rules}\n\n${input.text}` : input.text;
      const dispatch = () =>
        this.dispatchInput(id, { ...input, text, mode, transcriptItemId: userItem.id }, undefined, {
          check: () => {
            receipt.delivery?.signal.throwIfAborted();
            this.assertRoutineDispatch(id, mode, 2, source);
          },
          handOff: () => receipt.delivery?.handOff(userItem.id),
          record: () => this.host.emit(id, { type: 'item.upsert', item: userItem }),
          reportFailure: (error) => this.host.note(id, `${receipt.label} could not be delivered: ${errorMessage(error)}`, 'warn')
        });
      if (waits) this.hold(id, { item: userItem.id, send: dispatch, urgent });
      else {
        try {
          await dispatch();
        } catch (error) {
          this.host.releaseLeaseIfIdle(id, 'send_failed');
          throw error;
        }
      }
      return;
    }
    if (source === 'user') this.markUnsent(id, userItem.id);
    this.host.emit(id, { type: 'item.upsert', item: userItem });
    // The sidebar orders rows by the user's own last message: stamp it before the harness even
    // starts, so the row moves up on the send rather than on whatever the turn does next.
    if (source === 'user') this.recordDirectUserActivity(meta, userItem.ts);
    // A session named from a dialog prompt or a goal is already carrying a placeholder, and that
    // placeholder is the better one: it was cut from what the user wrote, not from a `/goal …`
    // command the app composed. Keep it on screen and let the model replace it.
    if (isPlaceholderTitle(meta) && input.text.trim()) {
      const placeholder = meta.title === 'New session' ? titleFromPrompt(input.text) : meta.title;
      // A goal kickoff is the app's own prompt; the objective behind it is what names the session.
      const seed = (source === 'goal' && meta.goal?.objective?.trim()) || input.text;
      meta.title = placeholder;
      meta.titleIsPlaceholder = true;
      this.host.scheduleLlmTitle(id, { prompt: seed });
    }
    this.host.schedulePersist(meta);
    this.host.pushSessions();
    const text = promptWithFiles(input.text, files);
    const dispatch = () =>
      this.dispatchUserInput(meta, { ...input, mode, files: undefined, text, transcriptItemId: userItem.id }, input.text.startsWith('/'));
    if (waits) this.hold(id, { item: userItem.id, send: dispatch, urgent });
    else {
      try {
        await dispatch();
      } catch (error) {
        this.host.releaseLeaseIfIdle(id, 'send_failed');
        throw error;
      }
    }
  }

  /** The transcript keeps what the user typed; a bot also sees where its jobs stand, and a job what the app closed on. From here on the turn is the user's. */
  private async dispatchUserInput(meta: SessionMeta, input: UserInput & { transcriptItemId: string }, command: boolean): Promise<void> {
    const item = input.transcriptItemId;
    try {
      const state = meta.bot ? this.host.bots?.userTurn(meta, { item, withState: !command }) : undefined;
      await this.dispatchInput(meta.id, state ? { ...input, text: `${state}\n\n${input.text}` } : input, undefined, undefined, () => {
        this.clearUnsent(meta.id, item);
        this.host.bots?.delivered(meta, item);
      });
    } catch (error) {
      this.clearUnsent(meta.id, item);
      this.host.bots?.undelivered(meta, item);
      throw error;
    }
  }

  /** An urgent message goes before those that only wait, and ends the turn under way instead of waiting for its end. */
  private hold(id: string, message: HeldMessage): void {
    const held = this.held.get(id) ?? [];
    const at = message.urgent ? held.filter(({ urgent }) => urgent).length : held.length;
    this.held.set(id, [...held.slice(0, at), message, ...held.slice(at)]);
    this.showHeld(id);
    this.cutShort(id);
  }

  /** Ends the turn under way if an urgent message waits. */
  cutShort(id: string): void {
    const active = this.host.getActive(id);
    // A compaction is no turn, and the message goes out right after it.
    if (!this.held.get(id)?.[0]?.urgent || !active?.adapter.busy || active.compactionInFlight) return;
    void this.host
      .interrupt(id)
      .catch((error: unknown) => this.host.log('warn', `[${id}] could not end the turn for a new message: ${errorMessage(error)}`));
  }

  private showHeld(id: string): void {
    const meta = this.host.getSession(id);
    if (!meta) return;
    meta.queued = this.held.get(id)?.length ?? 0;
    this.host.pushSessions();
  }

  /**
   * Sends the first message that waited, if the conversation is really free: a runtime also goes idle
   * while it is starting for a message that is still on its way.
   */
  releaseHeld(id: string): boolean {
    const active = this.host.getActive(id);
    if (
      this.host.configDispatchCount(id) > 0 ||
      (active && (active.starting || active.adapter.busy || active.turnPending || active.approvals.size || active.tearingDown || active.compactionInFlight))
    ) {
      return false;
    }
    const [next, ...rest] = this.held.get(id) ?? [];
    if (!next) return false;
    if (rest.length) this.held.set(id, rest);
    else this.held.delete(id);
    this.showHeld(id);
    void next.send().catch((error: unknown) => {
      this.host.emit(id, { type: 'error', message: errorMessage(error) });
      this.releaseHeld(id);
    });
    return true;
  }

  dropHeld(id: string): void {
    const dropped = this.held.get(id) ?? [];
    const waiting = dropped.length;
    this.held.delete(id);
    const meta = this.host.getSession(id);
    for (const { item } of dropped) this.clearUnsent(id, item);
    if (meta) for (const { item } of dropped) this.host.bots?.undelivered(meta, item);
    if (meta && waiting) meta.queued = 0;
    if (waiting) {
      this.host.note(id, `${waiting === 1 ? 'A waiting message was' : `${waiting} waiting messages were`} not sent, because the session stopped.`, 'warn');
    }
  }

  recordDirectUserActivity(meta: SessionMeta, ts: number): void {
    meta.lastUserMessageAt = ts;
    // Writing to a session is looking at it.
    delete meta.unseenAt;
    delete meta.unseenFailed;
  }

  /** Replaces a sent prompt only when its adapter can restore a durable pre-message checkpoint. */
  async editAndResend(id: string, userItemId: string, input: UserInput): Promise<TranscriptItem[]> {
    this.host.assertNoReview(id);
    const meta = this.host.getSession(id);
    if (meta) this.host.bots?.typed(meta, { item: userItemId, text: input.text });
    try {
      return await this.host.withoutControlled(id, () => this.editUncontrolled(id, userItemId, input));
    } catch (error) {
      if (meta) this.host.bots?.undelivered(meta, userItemId);
      throw error;
    }
  }

  private async editUncontrolled(id: string, userItemId: string, input: UserInput): Promise<TranscriptItem[]> {
    const meta = this.host.getSession(id);
    if (!meta) throw new Error('Session not found');
    if (!input.text.trim() && !input.images?.length && !input.files?.length) throw new Error('Message cannot be empty');
    if (meta.status === 'running' || meta.status === 'starting' || meta.status === 'awaiting') {
      throw new Error('Wait for the current turn to finish before editing a message');
    }

    const items = await this.host.store.readTranscript(id);
    const index = items.findIndex((item) => item.id === userItemId && item.kind === 'user');
    if (index < 0) throw new Error('Message no longer exists in this transcript');
    const previous = items[index] as Extract<TranscriptItem, { kind: 'user' }>;
    if (previous.routine) throw new Error('Routine fires cannot be edited and resent. Start a new turn from the composer.');
    if (previous.bot) throw new Error('Only your own messages can be edited and resent.');
    if (previous.sharedSkill || isSharedSkillCommand(input.text)) {
      throw new Error('Shared skills cannot be edited and resent. Start a new turn from the composer.');
    }
    await this.host.acquireTurnLease(meta, input.overrideWriterLease);
    try {
      const active = await this.host.ensureActive(id);
      if (active.compactionInFlight || active.approvals.size || active.adapter.busy) {
        throw new Error('Wait for the current session activity to finish before editing a message');
      }
      if (!active.adapter.rewindToUserMessage) throw new Error('This harness does not support editing past messages yet');
      // Validate and write before rewinding: a failed upload must not discard later turns.
      const files = input.files ? await retainMessageFiles(this.host.store.sessionDir(id), input.files) : previous.files ?? [];
      await this.host.preserveUserInputs(meta, items);
      if (!(await active.adapter.rewindToUserMessage(userItemId))) throw new Error('This message can no longer be rewound');
      this.host.log('info', `[${id}] rewound to message ${userItemId} for edit-and-resend; ${items.length - index - 1} later item(s) dropped from the transcript`);
      const revised: TranscriptItem = {
        ...previous,
        text: input.text,
        images: input.images ?? previous.images,
        files: files.length ? files : undefined,
        queuedAs: 'now',
        userInput: measureUserInput(id, input.text)
      };
      // Context is now safely at the same boundary, so the persistence rewrite cannot diverge.
      active.liveItems.clear();
      active.firstUpsertSeq?.clear();
      active.dirty.clear();
      this.host.resetStreamCheckpoints(active);
      active.lastAssistantText = '';
      this.host.resetMergeState(meta, active);
      const rewrite = this.host.store.rewriteTranscript(id, [...items.slice(0, index), revised]);
      active.transcriptPrefixBytes = this.host.store.transcriptPrefixBytes(id);
      await rewrite;
      this.host.analytics.recordUserInputs(meta, [revised]);
      // A re-sent prompt is a user message too, so the sidebar treats this as its latest one.
      meta.lastUserMessageAt = Date.now();
      this.host.schedulePersist(meta);
      this.host.pushSessions();
      this.markUnsent(id, userItemId);
      await this.dispatchUserInput(meta, { text: promptWithFiles(revised.text, files), images: revised.images, mode: 'now', transcriptItemId: userItemId }, revised.text.startsWith('/'));
      return await this.host.transcript(id);
    } catch (error) {
      this.host.releaseLeaseIfIdle(id, 'edit_failed');
      throw error;
    }
  }

  private async dispatchInput(
    id: string,
    input: UserInput,
    shared?: SharedSkillAdmission,
    routine?: RoutineAdmission,
    onSend?: () => void
  ): Promise<void> {
    this.host.assertNotSwitchingHarness(id);
    if (this.host.isFastModeUpdating(id)) throw new Error('Wait for the Fast mode update to finish.');
    return this.host.withConfigDispatch(id, () => this.dispatchReservedInput(id, input, shared, routine, onSend));
  }

  /** A runtime reads who its bot is once. After an edit the next turn starts a new one; a turn under way finishes first. */
  private async renewConversation(id: string): Promise<void> {
    const meta = this.host.getSession(id);
    const active = this.host.getActive(id);
    if (!meta || active?.botRevision === undefined || active.botRevision === this.host.bots?.revision(meta)) return;
    // What a job left running would end with its harness. It is told the next time.
    if (meta.bot?.role === 'job' && meta.ongoing?.length) return;
    if (active.starting || active.adapter.busy || active.turnPending || active.approvals.size || active.compactionInFlight) return;
    await this.host.stopOrdinary(id);
    this.showHeld(id);
  }

  /** Resolves once a compaction that is under way is over, well or not. */
  private async compacted(id: string, { compactionInFlight }: ActiveSession): Promise<void> {
    if (!compactionInFlight) return;
    try {
      await compactionInFlight;
    } catch (error) {
      this.host.log('debug', `[${id}] prior compaction settled with error: ${errorMessage(error)}`);
    }
  }

  private async dispatchReservedInput(
    id: string,
    input: UserInput,
    shared?: SharedSkillAdmission,
    routine?: RoutineAdmission,
    onSend?: () => void
  ): Promise<void> {
    const conversation = this.host.getActive(id);
    if (conversation?.botRevision !== undefined) {
      // It can't be renewed while it compacts.
      await this.compacted(id, conversation);
      await this.renewConversation(id);
    }
    const active = await this.host.ensureActive(id, shared?.assertCurrent ?? routine?.check);
    routine?.check();
    // Compaction can run without marking an adapter busy. Keep a new turn from reading or
    // mutating its context until that operation has settled.
    if (active.compactionInFlight) await this.compacted(id, active);
    // Whatever waited goes out after it. A command says itself what is to happen to the context.
    if (!input.text.startsWith('/')) await this.host.compactBeforeTurn(id);
    const assertCurrent = () => {
      if (this.host.getActive(id) !== active || active.tearingDown || active.uncertain) throw new Error('Session stopped before the message could be sent.');
    };
    assertCurrent();
    const prepared = await this.host.preparePreamble(id, input);
    if (shared) {
      await shared.beforeSend();
      shared.assertCurrent();
    }
    assertCurrent();
    routine?.check();
    const queuedBehindClaudeTurn =
      routine &&
      active.adapter.id === 'claude' &&
      input.mode === 'queue' &&
      (active.adapter.busy || active.turnPending || this.host.getSession(id)?.status === 'running');
    const pending = (active.turnPending = Symbol());
    if (queuedBehindClaudeTurn) active.routineQueuedBehindClaudeTurn = pending;
    if (shared) {
      // Even if a saved app preamble starts with '/', the prepared text cannot invoke a native command.
      prepared.text = `Vocs Code Shared skill turn\n\n${prepared.text}`;
      shared.record(active);
    }
    try {
      // Normal Pi steering aborts the old run; release its approval waits before handing off.
      // Queued input retains its existing approval lifecycle.
      if (active.adapter.id === 'pi' && active.adapter.busy && input.mode !== 'queue') {
        this.host.cancelApprovals(id, active, 'Interrupted');
      }
      // An adapter can emit its turn before acknowledging the send.
      routine?.record();
      routine?.handOff?.();
      onSend?.();
      await active.adapter.send(prepared);
      // Real adapters mark themselves busy or emit running before `send()` resolves; if an adapter
      // returned immediately while still idle with no pending approvals/work, release the turn lease.
      const currentMeta = this.host.getSession(id);
      if (
        !active.adapter.busy &&
        (!currentMeta || (currentMeta.status !== 'running' && currentMeta.status !== 'starting' && currentMeta.status !== 'awaiting'))
      ) {
        this.host.releaseLeaseIfIdle(id, 'send_settled', true);
      }
    } catch (e) {
      if (active.routineQueuedBehindClaudeTurn === pending) active.routineQueuedBehindClaudeTurn = undefined;
      // A refused send may go idle without a turn item. Retire only its own marker.
      if (active.turnPending === pending && !active.adapter.busy) active.turnPending = undefined;
      if (shared) {
        // Missing acknowledgement may mean it ran. Keep this runtime fenced until explicit Stop
        // instead of letting a second send overwrite the unconfirmed turn's state.
        if (active.sharedSkillTurn && this.host.getActive(id) === active) active.uncertain = true;
        throw new Error('Could not confirm the Shared skill send. Check the session before trying again; Vocs did not retry.');
      }
      routine?.reportFailure(e);
      throw e;
    }
    await this.host.consumePreamble(id, shared ? 'shared-skill' : undefined);
  }
}
