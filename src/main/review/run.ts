/**
 * One reviewer from its copy to its report. The reviews of jobs, those the user asks for elsewhere and investigations all
 * go through here, so each of them has the same copy, gate and checks.
 */
import type { AppSettings, BotSessionTag, PiRuntime, SessionEvent, TranscriptItem } from '../../shared/types';
import { canReview, type ReviewAttempt, type ReviewAxis, type ReviewFinding, type ReviewState, type ReviewStatus, criterionId } from '../../shared/review';
import { harnessShort } from '../../shared/session-title';
import { usageLimitOf, type UsageLimit } from '../../shared/usage-limit';
import type { BotContext } from '../bots/context';
import { STALL } from '../bots/watch';
import type { ReviewContext } from '../harness/types';
import { redactSecrets } from '../log';
import { errorMessage } from '../util/async';
import { REVIEWERS } from './harnesses';
import { correctionText, readReport, type Report } from './report';
import { independence, reviewerPrompt, reviewerTask, type RoleSession } from './roles';
import { ReviewHeld, type ReviewCopies, type ReviewCopy } from './snapshot';

export type Ending = { status: 'completed' } | { status: 'failed'; error?: string; limit?: UsageLimit } | { status: 'stopped' | 'stale'; detail: string };

/** A review that is under way. */
export interface Run {
  attemptId: string;
  sessionId?: string;
  context?: ReviewContext;
  /** When its session last said or did anything. */
  sign: number;
  /** Keeps a message that is on its way from being sent. */
  halt: AbortController;
  /** Its session has done its part. Putting that away stops it, which is nobody's stop. */
  over?: boolean;
  /** Set once it is to end early, whatever step it is in. */
  cut?: Extract<Ending, { status: 'stopped' | 'stale' }>;
  end?: ((ending: Ending) => void) | undefined;
}

export type Reviewer = RoleSession & { held?: string; piRuntime?: PiRuntime; goesTo: { name: string; route: string } };

/** Claude Code has no such level, so it isn't asked for one. */
export const askedOf = ({ harness, model, effort }: RoleSession): Pick<RoleSession, 'model' | 'effort'> => ({ ...(model ? { model } : {}), ...(effort && (effort !== 'minimal' || harness !== 'claude') ? { effort } : {}) });

/** What a reviewer runs on, with what the harness's own settings add, and who gets the code. Or why it can't run. `who`: what is reviewed, in the reason. */
export async function reviewerOn(settings: AppSettings, role: RoleSession, { who, roots, piRuntime: runtime }: { who: string; roots: readonly [string, ...string[]]; piRuntime?: PiRuntime | undefined }): Promise<Reviewer> {
  const { harness } = role;
  if (!canReview(harness)) return { ...role, goesTo: { name: '', route: '' }, held: `Waiting for a supported review session. ${who} runs on ${harnessShort(harness)}, and the app can’t yet keep a ${harnessShort(harness)} reviewer inside its copy. Not reviewed.` };
  const piRuntime = harness === 'pi' ? runtime : undefined;
  // As for any session without a model of its own: the app's choice first, then what the harness's settings say. Pi's SDK doesn't ask the app.
  const chosen = role.model ?? (piRuntime === 'sdk' ? undefined : settings.defaultModelByHarness[harness]);
  const file = await REVIEWERS[harness].settings(settings, chosen, { roots, ...(piRuntime ? { piRuntime } : {}) });
  const model = chosen ?? file.model;
  const goesTo = await REVIEWERS[harness].sendsTo(settings, model);
  const held = file.held ?? goesTo.held;
  return {
    ...role, goesTo, ...(piRuntime ? { piRuntime } : {}), ...(held ? { held: `${held} Not reviewed.` } : {}), ...(model ? { model } : {}), ...(!role.effort && file.effort ? { effort: file.effort } : {}),
    source: { ...role.source, ...(role.model || !model ? {} : { model: chosen ? 'app' as const : 'harness' as const }), ...(!role.effort && file.effort ? { effort: 'harness' as const } : {}) }
  };
}

export function cutRun(run: Run, how: NonNullable<Run['cut']>): void {
  run.cut ??= how;
  run.halt.abort();
  run.end?.(run.cut);
}

/** Something its session did. */
export function hear(run: Run, event: SessionEvent, now: number): void {
  run.sign = now;
  if (event.type === 'error' && event.fatal) run.end?.({ status: 'failed', error: event.message });
  else if (event.type === 'status' && (event.status === 'error' || event.status === 'stopped')) run.end?.({ status: 'failed', ...(event.detail ? { error: event.detail } : {}) });
  else if (event.type === 'item.upsert' && event.item.kind === 'turn') {
    const { item } = event;
    const limit = item.status === 'completed' ? undefined : usageLimitOf(item, now);
    run.end?.(item.status === 'completed' ? { status: 'completed' } : { status: 'failed', ...(item.error ? { error: item.error } : {}), ...(limit ? { limit } : {}) });
  }
}

/** The model the harness itself named last. Its own notices carry a made-up one, such as `<synthetic>`. */
export const assistantModel = (items: readonly TranscriptItem[]): string | undefined => {
  const item = items.findLast((entry) => entry.kind === 'assistant' && !!entry.model && !entry.model.startsWith('<'));
  return item?.kind === 'assistant' ? item.model : undefined;
};
export const lastText = (items: readonly TranscriptItem[]): string => { const said = items.findLast((item) => item.kind === 'assistant' && item.text.trim()); return said?.kind === 'assistant' ? said.text : ''; };

const GO_ON = 'A usage limit cut you off, and it is over now. Go on where you stopped, and end with the whole report. This is what you were asked:';

/** What a session is asked, and how its last message is read. */
export interface Asked<T> {
  prompt: string;
  task: string;
  read(said: string, copy: ReviewCopy): Promise<{ report: T } | { problem: string }>;
  /** What it counts as once the form was wrong a second time. */
  unreadable(problem: string): T;
}
/** A review of one axis. `round`: without an earlier result to go by it is a first look, whichever round it is. `criteria`: how many Spec has to answer. */
export const reviewOf = (axis: ReviewAxis, round: number, criteria: number): Asked<Report> => ({
  prompt: reviewerPrompt(round, axis), task: reviewerTask(round, axis),
  read: async (said, copy) => readReport(said, axis, new Set([...copy.source, ...copy.changed]), copy.input, Array.from({ length: criteria }, (_, at) => criterionId(at))),
  unreadable: (problem) => ({ status: 'inconclusive', detail: `Its report could not be read, also not after one more try. ${problem}`, findings: [], inspected: [], limitations: [] })
});
/** What is written down about a session while it works, for a review and for an investigation alike. */
export type SessionRecord = Pick<ReviewAttempt, 'sessionId' | 'startedAt' | 'manifest' | 'limitations' | 'settings' | 'corrected' | 'limited'> & { status: string };

export interface Reading<T> {
  attempt: Pick<ReviewAttempt, 'id' | 'corrected'>;
  asked: Asked<T>;
  role: Reviewer;
  copy: ReviewCopy;
  /** Said after the task, in the app's own words. */
  also?: string;
  title: string;
  projectRoot: string;
  tag: Extract<BotSessionTag, { role: 'review' }>;
  /** Whose message its session shows. */
  from: { name: string; title: string };
  edit(change: (attempt: SessionRecord) => void): Promise<void>;
  /** The session a usage limit cut off. It goes on there instead of in a new one. */
  resume?: string;
  /** Asked now and then while it works. */
  watch?(): void;
}

export class ReviewRunner {
  constructor(private readonly ctx: BotContext, private readonly copies: ReviewCopies, private readonly isClosed: () => boolean) {}

  private warn(what: string) { return (error: unknown) => this.ctx.deps.log('warn', `reviews: ${what}: ${errorMessage(error)}`); }

  /** Opens the session, asks it, and reads what it reports. Its copy has to be the same afterwards, or nothing of it counts. */
  async read<T>(run: Run, reading: Reading<T>): Promise<{ ending: Ending; report?: T | undefined; said: string }> {
    const { sessions } = this.ctx.deps;
    const { attempt: { id, corrected }, asked, role, copy, title, projectRoot, tag, edit, resume } = reading;
    let ending: Ending = { status: 'failed' };
    let report: T | undefined;
    let said = '';
    try {
      if (!canReview(role.harness)) throw new ReviewHeld('This harness can’t be reviewed on.');
      run.context = { gate: REVIEWERS[role.harness].gate(copy.root), prompt: asked.prompt, route: role.goesTo.route };
      const meta = resume ? sessions.get(resume) : await sessions.createForBot({
        title,
        config: { harness: role.harness, ...(role.model ? { model: role.model } : {}), ...(role.effort ? { effort: role.effort } : {}), ...(role.piRuntime ? { piRuntime: role.piRuntime } : {}), projectRoot, permissionMode: 'plan', useWorktree: false }
      }, { ...tag, attemptId: id }, copy.root);
      if (!meta) throw new ReviewHeld('The session it was to go on in is gone.');
      run.sessionId = meta.id;
      await edit((draft) => {
        delete draft.limited;
        // One that was stopped meanwhile stays so.
        if (!run.cut) draft.status = 'running';
        if (!resume) Object.assign(draft, {
          sessionId: meta.id, startedAt: this.ctx.now(), manifest: copy.manifest, limitations: [...copy.limitations],
          settings: { harness: role.harness, asked: askedOf(role), source: role.source }
        });
      });
      const task = `${asked.task}${reading.also ? ` ${reading.also}` : ''}`;
      ending = await this.turn(run, reading, resume ? `${GO_ON}\n\n${task}` : task);
      for (let tries = corrected ? 1 : 0; ending.status === 'completed' && !report; tries++) {
        said = lastText(await sessions.transcript(meta.id));
        const read = await asked.read(said, copy);
        if ('report' in read) report = read.report;
        else if (tries) report = asked.unreadable(read.problem);
        else {
          await edit((draft) => { draft.corrected = true; });
          ending = await this.turn(run, reading, correctionText(read.problem));
        }
      }
      const changed = await this.copies.changed(copy);
      if (changed) { report = undefined; if (!run.cut) ending = { status: 'failed', error: changed }; }
    } catch (error) {
      ending = { status: 'failed', error: errorMessage(error) };
    }
    return { ending, report, said };
  }

  /** The report of a reviewer that was done before the app closed. Undefined if what it said last is none. */
  async saidBefore<T>(sessionId: string, { asked, copy }: Pick<Reading<T>, 'asked' | 'copy'>): Promise<{ report: T; said: string } | undefined> {
    const said = lastText(await this.ctx.deps.sessions.transcript(sessionId));
    const read = await asked.read(said, copy);
    return 'report' in read ? { report: read.report, said } : undefined;
  }

  /** One turn of the reviewer: over once it ended, was cut short, or has been silent for too long. */
  private async turn(run: Run, { from, watch: look }: Pick<Reading<unknown>, 'from' | 'watch'>, text: string): Promise<Ending> {
    const { sessions } = this.ctx.deps;
    const sessionId = run.sessionId ?? '';
    for (let tries = 0; sessions.routineState(sessionId, 'bot') === 'busy' && tries < 200; tries++) await new Promise((resolve) => setTimeout(resolve, 25));
    if (run.cut) return run.cut;
    if (this.isClosed()) return { status: 'failed' };
    run.sign = this.ctx.now();
    let watch: NodeJS.Timeout | undefined;
    try {
      return await new Promise<Ending>((resolve) => {
        run.end = resolve;
        watch = setInterval(() => {
          if (this.ctx.now() - run.sign > STALL.turnMs) resolve({ status: 'failed', error: 'The reviewer gave no sign for half an hour.' });
          else look?.();
        }, this.ctx.waits.pollMs);
        sessions.deliverBot(sessionId, text, { name: from.name, kind: 'brief', title: from.title }, 'now', { signal: run.halt.signal, handOff: () => undefined }).catch((error: unknown) => { resolve({ status: 'failed', error: errorMessage(error) }); });
      });
    } finally {
      clearInterval(watch);
      run.end = undefined;
    }
  }

  /** Its session goes into the archive, and nothing bounds or starts one for it any more. */
  async putAway(run: Run, copyId?: string): Promise<void> {
    run.over = true;
    if (run.sessionId) await this.ctx.deps.sessions.archiveForBot(run.sessionId).catch(this.warn(`${run.sessionId} could not be put away`));
    delete run.context;
    if (copyId) void this.discard(copyId);
  }

  /** Windows keeps the folder until the reviewer's process is gone, which can take a while. What still stays goes at the next start. */
  private async discard(id: string): Promise<void> {
    for (const wait of [0, 500, 2_000, 10_000, 60_000]) {
      if (wait) await new Promise<void>((resolve) => { setTimeout(resolve, wait).unref?.(); });
      if (this.isClosed()) return;
      try { await this.copies.remove(id); return; } catch (error) { if (wait === 60_000) this.warn(`${id} copy`)(error); }
    }
  }
}

/** Why it gave no answer, in one sentence. */
export const whyEnded = (ending: Ending): string | undefined => ending.status === 'stopped' || ending.status === 'stale' ? ending.detail : ending.status === 'failed' ? ending.limit ? 'A usage limit was reached. Start it again once that resets.' : redactSecrets(ending.error ?? 'The reviewer ended without a report.') : undefined;

/** Writes down how it ended. Worked out as it is saved: a stop until then stands, whatever the reviewer found. */
export function saveResult(draft: ReviewState, run: Run, { ending: came, report: found, model, builderModel, kept, at, findingId }: { ending: Ending; report: Report | undefined; model: string | undefined; builderModel: string | undefined; kept: string | undefined; at: number; findingId: () => string }): void {
  const ending = run.cut ?? came;
  const report = run.cut ? undefined : found;
  const status: ReviewStatus = report?.status ?? (ending.status === 'stopped' || ending.status === 'stale' ? ending.status : 'interrupted');
  const detail = report ? report.detail : whyEnded(ending);
  for (const entry of draft.attempts) if (entry.id === run.attemptId) {
    Object.assign(entry, { status, endedAt: at, independence: independence(builderModel, model), ...(detail ? { detail } : {}), ...(builderModel ? { builderModel } : {}), ...(kept ? { report: kept } : {}) });
    if (entry.settings && model) entry.settings.reported = { model };
    if (report) Object.assign(entry, { inspected: report.inspected, limitations: [...entry.limitations ?? [], ...report.limitations], ...(report.criteria ? { criteria: report.criteria } : {}) });
  }
  if (report && draft.attempts.some(({ id }) => id === run.attemptId)) draft.findings.push(...report.findings.map((finding): ReviewFinding => ({ v: 1, id: findingId(), attemptId: run.attemptId, ...finding })));
  for (const operation of draft.operations) if (operation.attemptId === run.attemptId && operation.action === 'start-review') Object.assign(operation, { state: run.sessionId ? 'done' : 'failed', settledAt: at });
}
