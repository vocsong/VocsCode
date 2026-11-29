/**
 * AssignmentService: keeps every Assignment (docs/ASSIGNMENTS.md) and its audit log.
 *
 * Rules it keeps:
 * - One writer. Every change runs on one queue, in order; nothing else writes these files.
 * - A change is saved before it is visible: the record is written atomically first, and only then
 *   replaces the live copy and is appended to the audit log. A failed write changes nothing.
 * - `rev` goes up by one per saved change. An audit line that could not be appended leaves a gap in
 *   the revs, which is visible; the log never invents a line to fill it.
 * - Every mission has one Assignment, found by its mission id, however many times the mission
 *   reports the same state (start, each saved change, every restart).
 *
 * Files: `<dir>/records/<id>.json` per Assignment, `<dir>/audit/YYYY-MM.jsonl` for the log.
 * No Electron imports.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  ASSIGNMENT_FINAL,
  assignmentQueue,
  CLASSIC_PRESET,
  type AssignmentActor,
  type AssignmentDetail,
  type AssignmentEvent,
  type AssignmentEventType,
  type AssignmentStatus,
  type AssignmentPresetRef,
  type AssignmentReview,
  type AssignmentView,
  type CheckRunSummary
} from '../../shared/assignments';
import type { MissionStage, MissionState } from '../../shared/mission-mode';
import type { Logger } from '../log';
import type { MissionAssignmentPort } from '../mission-mode/contracts';
import type { MissionRecord } from '../mission-mode/record';
import { errorMessage, shortId } from '../util/async';
import { readJson, writeJson } from '../util/fs';
import { AssignmentAuditLog } from './audit';

/** Example starting retention from the spec; audit metadata only, never content. */
export const AUDIT_RETENTION_DAYS = 180;

const MAX_TITLE = 120;
const MAX_BRIEF = 16_000;
const RECORD_NAME = /^(a_[a-z0-9]+)\.json$/;
const STATUSES: ReadonlySet<string> = new Set<AssignmentStatus>(['running', 'needs_you', 'interrupted', 'pr_open', 'done_local', 'merged', 'closed', 'stopped']);

/** What is kept on disk: the view without its derived queue, plus the request's idempotency key. */
export interface AssignmentRecord extends Omit<AssignmentView, 'queue'> {
  v: 1;
  idempotencyKey?: string;
}

export interface AssignmentServiceDeps {
  /** `<userData>/assignments`. */
  dir: string;
  log: Logger;
  /** Mission Control re-reads after this; it carries nothing. */
  changed?: () => void;
  /** Test seam. */
  now?: () => number;
  retentionDays?: number;
}

/** The parts of a mission record an Assignment follows, copied when the change is reported. */
interface MissionFacts {
  missionId: string;
  leadId: string;
  createdAt: number;
  state: MissionState;
  prOutcome?: 'merged' | 'closed';
  projectRoot: string;
  baseBranch?: string;
  leadBranch?: string;
  prUrl?: string;
  prMergeSha?: string;
  checks?: CheckRunSummary;
  preset?: AssignmentPresetRef;
  stage?: MissionStage;
  review?: AssignmentReview & { requestedAt?: number; submittedAt?: number; verdict?: 'approve' | 'changes' };
  brief?: { text: string; criteria?: string[]; issueUrl?: string };
  assignmentKey?: string;
  sourceSessionId?: string;
}

/** Classic follows its mission one to one. */
export function statusOfMission(state: MissionState, prOutcome?: 'merged' | 'closed'): AssignmentStatus {
  switch (state) {
    case 'running':
      return 'running';
    case 'waiting_user':
      return 'needs_you';
    case 'interrupted':
      return 'interrupted';
    case 'pr_open':
      return 'pr_open';
    case 'done_local':
      return 'done_local';
    case 'stopped':
      return 'stopped';
    case 'ended':
      return prOutcome === 'merged' ? 'merged' : 'closed';
  }
}

export class AssignmentService implements MissionAssignmentPort {
  private readonly records = new Map<string, AssignmentRecord>();
  private readonly byMission = new Map<string, string>();
  /** `assignments:create` idempotency keys, to the Assignment each created. */
  private readonly byKey = new Map<string, string>();
  /** The owner's request for a mission whose Assignment could not be created yet. */
  private readonly pendingStart = new Map<string, { title: string; brief?: string }>();
  private readonly audit: AssignmentAuditLog;
  private loading?: Promise<void>;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: AssignmentServiceDeps) {
    this.audit = new AssignmentAuditLog(path.join(deps.dir, 'audit'), deps.log);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private recordFile(id: string): string {
    return path.join(this.deps.dir, 'records', `${id}.json`);
  }

  /** Reads every record and expires old audit segments. Run once before missions report in. */
  load(): Promise<void> {
    this.loading ??= this.loadOnce();
    return this.loading;
  }

  private async loadOnce(): Promise<void> {
    const dir = path.join(this.deps.dir, 'records');
    let names: string[] = [];
    try {
      names = await fs.readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.deps.log('warn', `assignments: could not list ${dir}: ${errorMessage(e)}`);
    }
    for (const name of names) {
      const m = RECORD_NAME.exec(name);
      if (!m) continue;
      const record = parseAssignmentRecord(await readJson<unknown>(path.join(dir, name), null, { log: this.deps.log }));
      if (!record || record.id !== m[1]) {
        this.deps.log('warn', `assignments: ${name} is not a readable Assignment; it was skipped`);
        continue;
      }
      this.records.set(record.id, record);
      for (const run of record.runs) this.byMission.set(run.missionId, record.id);
      if (record.idempotencyKey) this.byKey.set(record.idempotencyKey, record.id);
    }
    try {
      const expired = await this.audit.prune(this.deps.retentionDays ?? AUDIT_RETENTION_DAYS, this.now());
      if (expired.length) this.deps.log('info', `assignments: expired audit segment(s) ${expired.join(', ')}`);
    } catch (e) {
      this.deps.log('warn', `assignments: audit retention failed: ${errorMessage(e)}`);
    }
  }

  /** Newest first. The brief stays out of the list; `detail` has it. */
  list(): AssignmentView[] {
    return [...this.records.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .map((r) => {
        const { brief: _brief, ...rest } = toView(r);
        return rest;
      });
  }

  get(id: string): AssignmentView | null {
    const record = this.records.get(id);
    return record ? toView(record) : null;
  }

  /** The Assignment of a mission, if it has one yet. */
  forMission(missionId: string): AssignmentView | null {
    const id = this.byMission.get(missionId);
    return id ? this.get(id) : null;
  }

  /** The mission an `assignments:create` key started, across restarts. */
  forKey(key: string): { leadId: string; missionId: string } | undefined {
    const id = this.byKey.get(key);
    const run = id ? this.records.get(id)?.runs[0] : undefined;
    return run ? { leadId: run.leadId, missionId: run.missionId } : undefined;
  }

  async detail(id: string): Promise<AssignmentDetail | null> {
    const assignment = this.get(id);
    if (!assignment) return null;
    return { assignment, events: await this.audit.read((e) => e.assignmentId === id) };
  }

  /** Resolves once every change reported so far is saved (or has failed). */
  idle(): Promise<void> {
    return this.queue;
  }

  // -------------------------------------------------------------------------------------------
  // MissionAssignmentPort

  missionChanged(record: Readonly<MissionRecord>, context: { title: string; brief?: string; prOutcome?: 'merged' | 'closed' }): void {
    const facts = factsOf(record, context.prOutcome);
    if (context.brief !== undefined && !this.byMission.has(facts.missionId)) {
      this.pendingStart.set(facts.missionId, { title: context.title, brief: context.brief });
    }
    this.enqueue(`mission ${facts.missionId}`, () => this.applyMission(facts, context.title));
  }

  missionRemoved(record: Readonly<MissionRecord>): void {
    const missionId = record.id;
    this.enqueue(`mission ${missionId}`, async () => {
      const id = this.byMission.get(missionId);
      const current = id ? this.records.get(id) : undefined;
      if (!current) return;
      const next = structuredClone(current);
      if (!ASSIGNMENT_FINAL.has(next.status)) next.status = 'stopped';
      const run = next.runs.find((r) => r.missionId === missionId);
      if (run) {
        run.endedAt ??= this.now();
        run.leadDeleted = true;
      }
      await this.commit(current, next, [
        { type: 'run.removed', actor: { kind: 'owner' }, missionId, reason: 'lead_deleted', ...(next.status !== current.status ? { from: current.status, to: next.status } : {}) }
      ]);
    });
  }

  // -------------------------------------------------------------------------------------------

  private async applyMission(facts: MissionFacts, fallbackTitle: string): Promise<void> {
    const status = statusOfMission(facts.state, facts.prOutcome);
    const id = this.byMission.get(facts.missionId);
    const current = id ? this.records.get(id) : undefined;
    if (!current) return this.createForMission(facts, status, fallbackTitle);

    const next = structuredClone(current);
    next.status = status;
    next.projectRoot = facts.projectRoot;
    setOptional(next, 'baseBranch', facts.baseBranch ?? current.baseBranch);
    setOptional(next, 'branch', facts.leadBranch ?? current.branch);
    if (facts.prUrl) next.pr = prOf(facts, status);
    let run = next.runs.find((r) => r.missionId === facts.missionId);
    if (!run) {
      run = { missionId: facts.missionId, leadId: facts.leadId, startedAt: facts.createdAt };
      next.runs.push(run);
    }
    if (ASSIGNMENT_FINAL.has(status)) run.endedAt ??= this.now();
    else delete run.endedAt;
    if (facts.checks) next.checks = facts.checks;
    if (facts.stage) next.stage = facts.stage;
    if (facts.review) next.review = reviewOf(facts.review);

    const events: PendingEvent[] = [];
    if (status !== current.status) events.push({ type: 'assignment.status', actor: actorFor(status), missionId: facts.missionId, from: current.status, to: status });
    if (facts.prUrl && facts.prUrl !== current.pr?.url) events.push({ type: 'pr.linked', actor: { kind: 'app' }, missionId: facts.missionId, prUrl: facts.prUrl });
    if (facts.checks && facts.checks.runId !== current.checks?.runId) events.push(checksEvent(facts.missionId, facts.checks));
    events.push(...reviewEvents(facts, current.review));
    await this.commit(current, next, events);
  }

  private async createForMission(facts: MissionFacts, status: AssignmentStatus, fallbackTitle: string): Promise<void> {
    const start = this.pendingStart.get(facts.missionId);
    const now = this.now();
    // An Issue→PR request carries its own brief on the mission record, so even a late creation keeps it.
    const requested = !!facts.assignmentKey;
    const briefText = facts.brief?.text ?? start?.brief;
    const owner = requested || !!start;
    const record: AssignmentRecord = {
      v: 1,
      id: shortId('a_'),
      rev: 1,
      title: clip((start?.title ?? (facts.brief ? firstLine(facts.brief.text) : '') ?? '').trim() || fallbackTitle.trim() || 'Mission', MAX_TITLE),
      ...(briefText ? { brief: clip(briefText, MAX_BRIEF) } : {}),
      source: requested ? { kind: 'request', ...(facts.brief?.issueUrl ? { issueUrl: facts.brief.issueUrl } : {}), ...(facts.sourceSessionId ? { sessionId: facts.sourceSessionId } : {}) } : start ? { kind: 'mission' } : { kind: 'backfill' },
      preset: facts.preset ? { ...facts.preset } : { ...CLASSIC_PRESET },
      ...(facts.brief?.criteria?.length ? { criteria: facts.brief.criteria } : {}),
      ...(facts.stage ? { stage: facts.stage } : {}),
      ...(facts.review ? { review: reviewOf(facts.review) } : {}),
      ...(facts.assignmentKey ? { idempotencyKey: facts.assignmentKey } : {}),
      status,
      projectRoot: facts.projectRoot,
      ...(facts.baseBranch ? { baseBranch: facts.baseBranch } : {}),
      ...(facts.leadBranch ? { branch: facts.leadBranch } : {}),
      ...(facts.prUrl ? { pr: prOf(facts, status) } : {}),
      ...(facts.checks ? { checks: facts.checks } : {}),
      runs: [{ missionId: facts.missionId, leadId: facts.leadId, startedAt: facts.createdAt, ...(ASSIGNMENT_FINAL.has(status) ? { endedAt: now } : {}) }],
      createdAt: now,
      updatedAt: now
    };
    const events: PendingEvent[] = [
      { type: 'assignment.created', actor: owner ? { kind: 'owner' } : { kind: 'app' }, to: status, ...(owner ? {} : { reason: 'backfill' }) },
      { type: 'run.started', actor: owner ? { kind: 'owner' } : { kind: 'app' }, missionId: facts.missionId }
    ];
    if (facts.prUrl) events.push({ type: 'pr.linked', actor: { kind: 'app' }, missionId: facts.missionId, prUrl: facts.prUrl });
    if (facts.checks) events.push(checksEvent(facts.missionId, facts.checks));
    events.push(...reviewEvents(facts, undefined));
    await this.commit(undefined, record, events);
    this.byMission.set(facts.missionId, record.id);
    if (facts.assignmentKey) this.byKey.set(facts.assignmentKey, record.id);
    this.pendingStart.delete(facts.missionId);
  }

  /**
   * Saves `next` when it differs from `current`: rev +1, atomic write, then the live copy and the
   * audit lines. Throws when the write fails, leaving everything as it was.
   */
  private async commit(current: AssignmentRecord | undefined, next: AssignmentRecord, events: PendingEvent[]): Promise<void> {
    if (current) {
      if (JSON.stringify(next) === JSON.stringify(current)) return;
      next.rev = current.rev + 1;
      next.updatedAt = this.now();
    }
    await writeJson(this.recordFile(next.id), next);
    this.records.set(next.id, next);
    for (const e of events) {
      const event: AssignmentEvent = { v: 1, id: shortId('ae_'), at: this.now(), assignmentId: next.id, rev: next.rev, ...e };
      try {
        await this.audit.append(event);
      } catch (err) {
        this.deps.log('warn', `assignments: could not append ${event.type} for ${next.id} (rev ${next.rev}): ${errorMessage(err)}`);
      }
    }
    try {
      this.deps.changed?.();
    } catch {
      // A notification failure is the listener's problem, not a reason to report the save as failed.
    }
  }

  private enqueue(label: string, work: () => Promise<void>): void {
    const run = async () => {
      await this.load();
      await work();
    };
    this.queue = this.queue.then(run, run).catch((e) => {
      this.deps.log('warn', `assignments: ${label}: ${errorMessage(e)}`);
    });
  }
}

type PendingEvent = { type: AssignmentEventType; actor: AssignmentActor } & Partial<Pick<AssignmentEvent, 'from' | 'to' | 'missionId' | 'prUrl' | 'sha' | 'outcome' | 'verdict' | 'reason'>>;

/** The review as the Assignment keeps it: status, counts and when it was asked and answered; never its text. */
function reviewOf(r: NonNullable<MissionFacts['review']>): AssignmentReview {
  return {
    status: r.status,
    ...(r.sha ? { sha: r.sha } : {}),
    changesRounds: r.changesRounds,
    blocking: r.blocking,
    suggestions: r.suggestions,
    ...(r.requestedAt ? { requestedAt: r.requestedAt } : {}),
    ...(r.submittedAt ? { submittedAt: r.submittedAt } : {})
  };
}

/** What the review did since the saved copy: asked about a commit, and/or answered. Compared with what is on disk, so a restart repeats nothing. */
function reviewEvents(facts: MissionFacts, saved: AssignmentReview | undefined): PendingEvent[] {
  const r = facts.review;
  if (!r) return [];
  const out: PendingEvent[] = [];
  if (r.requestedAt && r.requestedAt !== saved?.requestedAt) out.push({ type: 'review.requested', actor: { kind: 'app' }, missionId: facts.missionId, ...(r.sha ? { sha: r.sha } : {}) });
  if (r.submittedAt && r.submittedAt !== saved?.submittedAt && r.verdict) {
    out.push({ type: 'review.returned', actor: { kind: 'app' }, missionId: facts.missionId, ...(r.sha ? { sha: r.sha } : {}), verdict: r.verdict });
  }
  return out;
}

/** The app ran the checks itself, so the app is the actor; the line names the commit and the outcome only. */
function checksEvent(missionId: string, checks: CheckRunSummary): PendingEvent {
  return { type: 'checks.recorded', actor: { kind: 'app' }, missionId, sha: checks.sha, outcome: checks.outcome };
}

/** A merged or closed PR is what GitHub reported; other changes are what the mission engine saved. */
function actorFor(status: AssignmentStatus): AssignmentActor {
  return status === 'merged' || status === 'closed' ? { kind: 'github' } : { kind: 'app' };
}

function factsOf(record: Readonly<MissionRecord>, legacyOutcome?: 'merged' | 'closed'): MissionFacts {
  const prOutcome = record.prOutcome ?? legacyOutcome;
  return {
    missionId: record.id,
    leadId: record.leadId,
    createdAt: record.createdAt,
    state: record.state,
    ...(prOutcome ? { prOutcome } : {}),
    projectRoot: record.projectRoot,
    ...(record.baseBranch ? { baseBranch: record.baseBranch } : {}),
    ...(record.leadBranch ? { leadBranch: record.leadBranch } : {}),
    ...(record.pr?.url ? { prUrl: record.pr.url } : {}),
    ...(record.pr?.mergeSha ? { prMergeSha: record.pr.mergeSha } : {}),
    ...(record.checks ? { checks: structuredClone(record.checks) } : {}),
    ...(record.preset ? { preset: { ...record.preset } } : {}),
    ...(record.stage ? { stage: record.stage } : {}),
    ...(record.review
      ? {
          review: {
            status: record.review.status,
            ...(record.review.sha ? { sha: record.review.sha } : {}),
            changesRounds: record.review.changesRounds,
            blocking: (record.review.findings ?? []).filter((f) => f.severity === 'blocking').length,
            suggestions: (record.review.findings ?? []).filter((f) => f.severity !== 'blocking').length,
            ...(record.review.requestedAt ? { requestedAt: record.review.requestedAt } : {}),
            ...(record.review.submittedAt ? { submittedAt: record.review.submittedAt } : {}),
            ...(record.review.status === 'approved' ? { verdict: 'approve' as const } : record.review.status === 'changes' ? { verdict: 'changes' as const } : {})
          }
        }
      : {}),
    ...(record.brief ? { brief: structuredClone(record.brief) } : {}),
    ...(record.assignmentKey ? { assignmentKey: record.assignmentKey } : {}),
    ...(record.sourceSessionId ? { sourceSessionId: record.sourceSessionId } : {})
  };
}

function prOf(facts: MissionFacts, status: AssignmentStatus): NonNullable<AssignmentRecord['pr']> {
  return { url: facts.prUrl!, ...(status === 'merged' || status === 'closed' ? { outcome: status } : {}), ...(facts.prMergeSha ? { mergeSha: facts.prMergeSha } : {}) };
}

function firstLine(text: string): string {
  return text.trim().split('\n', 1)[0]?.trim() ?? '';
}

function toView(record: AssignmentRecord): AssignmentView {
  const { v: _v, idempotencyKey: _key, ...rest } = record;
  return structuredClone({ ...rest, queue: assignmentQueue(record.status, record.stage) });
}

function setOptional<K extends 'baseBranch' | 'branch'>(target: AssignmentRecord, key: K, value: string | undefined): void {
  if (value) target[key] = value;
  else delete target[key];
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A record as read from disk, or null when it is not one this version can trust. */
export function parseAssignmentRecord(raw: unknown): AssignmentRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<AssignmentRecord>;
  if (r.v !== 1 || typeof r.id !== 'string' || !/^a_[a-z0-9]+$/.test(r.id)) return null;
  if (typeof r.rev !== 'number' || !Number.isInteger(r.rev) || r.rev < 1) return null;
  if (typeof r.title !== 'string' || typeof r.projectRoot !== 'string' || typeof r.status !== 'string' || !STATUSES.has(r.status)) return null;
  if (typeof r.createdAt !== 'number' || typeof r.updatedAt !== 'number') return null;
  if (!r.preset || (r.preset.id !== 'classic' && r.preset.id !== 'issue_pr') || typeof r.preset.version !== 'number') return null;
  if (!r.source || (r.source.kind !== 'mission' && r.source.kind !== 'request' && r.source.kind !== 'backfill')) return null;
  if (!Array.isArray(r.runs)) return null;
  const runs = r.runs.filter((run) => !!run && typeof run.missionId === 'string' && typeof run.leadId === 'string' && typeof run.startedAt === 'number');
  if (runs.length !== r.runs.length) return null;
  return { ...(r as AssignmentRecord), runs };
}
