/**
 * MissionService: the engine of Mission mode. It turns a session into a mission's Lead, runs the
 * Mission tools the gateway dispatches, routes Builder permission requests, and keeps one durable
 * record per mission at `<sessionDir(leadId)>/mission.json`.
 *
 * Rules it keeps:
 * - Host messages reach a Lead or Builder only between turns: one combined message per idle
 *   boundary, after a short debounce, never as steering. A busy target gets them at its next idle.
 * - Tools answer at once. Slow git work (landing, push, PR) finishes in the background and reports
 *   back as a host message.
 * - Every state change is written to the record first; a failed write leaves memory unchanged and
 *   the tool call reports it.
 * - A request only the user may answer stays with the user; the Lead can only recommend or deny.
 * - Nothing resumes after a restart until the user clicks Resume. Nothing force-pushes or merges.
 *
 * No Electron imports.
 */
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { branchNameFromText } from '../../shared/branch-prefix';
import { HARNESS_BY_ID } from '../../shared/harness-meta';
import {
  ISSUE_PR_VERSION,
  MISSION_LIMITS,
  missionSupport,
  type ApprovalMissionRoute,
  type MissionPreset,
  type MissionRole,
  type MissionToolArgs,
  type MissionView
} from '../../shared/mission-mode';
import type {
  ApprovalDecision,
  ApprovalRequest,
  AppSettings,
  CreateSessionRequest,
  SessionEventEnvelope,
  SessionMeta,
  TranscriptItem,
  UserInput
} from '../../shared/types';
import { gitRoot, type BranchGitState } from '../git';
import type { SessionManager } from '../session-manager';
import { errorMessage, shortId } from '../util/async';
import { readJson, writeJson } from '../util/fs';
import { samePath } from '../util/paths';
import { classifyBuilderRequest } from './approvals';
import type { MissionAssignmentPort, MissionGatewayPort, MissionSessionIdentity, MissionToolCall, MissionToolHandler, MissionToolResult } from './contracts';
import { MissionDeliveryQueue } from './delivery';
import {
  approvalPromptText,
  beforeRecap,
  clip,
  DELIVERING,
  DISPATCHING,
  findBuilder,
  inboxOf,
  isActive,
  leadMissionContext,
  makeInboxEntry,
  missionRoster,
  missionView,
  ok,
  OVER,
  parseMissionRecord,
  RECORD_FILE,
  RecordWriteError,
  refuse,
  Refusal,
  resolveBuilderSpec,
  REVIEWER_TARGET,
  who,
  type DeliveryTarget
} from './format';
import { ciVerdict, githubCi, type CiPort, type PrCiStatus } from './ci';
import { cleanMissionBuilders, inspectBuilderGitView, landBuilderOnLead, publishMission, type MissionGitActionsDeps } from './git-actions';
import { builderDiff, builderLog, createBuilderWorktree, currentHead, isLanded, MISSION_BRANCH_PREFIX, statusPorcelain } from './git-ops';
import type { MissionHooks } from './hooks';
import { adoptLeadSession, forkLeadSession, removeMissionWorktree, type LeadSetupDeps } from './lead-setup';
import { composeMissionInstructions, kickoffMessage, resumeMessage, reviewRequestMessage, type MissionPromptContext } from './prompts';
import type { BuilderRecord, InboxEntry, MissionRecord } from './record';
import { renderReport, type ReportChecks } from './report';
import type { AssignmentCreated, AssignmentCreateRequest, CheckRunSummary } from '../../shared/assignments';
import { checksMessage, describeResults, runPolicyChecks } from '../assignments/checks';
import { POLICY_PATH, readCheckPolicy, type PolicyRead } from '../assignments/policy';
import { createAssignmentIssue, UnconfirmedIssueError } from '../assignments/github-issue';
import { cleanBuilderWorktree, cleanLeadWorktree, orphanMissionWorktrees } from './sweep';

export type { BuilderRecord, InboxEntry, MissionRecord };

/** Issue→PR CI watch: how often it reads, how long a PR with no checks at all is waited for, when it gives up. */
const CI_POLL_MS = 60_000;
const CI_NO_CHECKS_GRACE_MS = 5 * 60_000;
const CI_TIMEOUT_MS = 3 * 60 * 60_000;
/** Consecutive unreadable answers before the Lead is told (the watch keeps trying). */
const CI_ERROR_LIMIT = 5;

function formatWait(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 120 ? `${minutes} minutes` : `${Math.round(minutes / 60)} hours`;
}

/** What the service needs of the session manager. */
export type MissionSessions = Pick<
  SessionManager,
  | 'get' | 'list' | 'transcript' | 'send' | 'sendHost' | 'emitHostItem' | 'setMission' | 'createMissionSession' | 'adoptMissionSession'
  | 'resolveApproval' | 'updateApprovalRoute' | 'activity' | 'subscribe' | 'stop' | 'moveTo' | 'refreshGitState' | 'note' | 'create' | 'delete'
>;

export interface MissionServiceDeps {
  sessions: MissionSessions;
  /** A session's data folder (SessionStore.sessionDir); the Lead's holds the mission record. */
  sessionDir: (sessionId: string) => string;
  settings: () => AppSettings;
  /** The user's `lead.md` / `builder.md` add-on (AppInstructions.mission). */
  appInstructions?: { mission(role: 'lead' | 'builder'): Promise<string | undefined> };
  /** The loopback gateway; its tokens are revoked when a session leaves the mission. */
  gateway?: () => MissionGatewayPort | undefined;
  /** Every mission's Assignment (AssignmentService); told after each saved record change. */
  assignments?: MissionAssignmentPort;
  /** `<userData>/assignments/evidence`: where app-run check logs and records go. Without it the app runs no checks. */
  evidenceDir?: string;
  /** Issue→PR's GitHub CI reader (default: `gh`). */
  ci?: CiPort;
  /** Test seams for the CI watch: poll interval (60 s), grace for a PR with no checks (5 min), give-up (3 h). */
  ciTiming?: { pollMs?: number; noChecksGraceMs?: number; timeoutMs?: number };
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** Test seam: the debounce before a host message goes out (default 1.5 s). */
  deliveryDelayMs?: number;
  /** Test seam: how long land_on_lead waits before finishing in the background (default 20 s). */
  landWaitMs?: number;
}

interface PendingApproval {
  missionId: string;
  builderId: string;
  sessionId: string;
  request: ApprovalRequest;
  /** A card of it sits in the Lead's transcript. */
  mirrored?: boolean;
  /** Who is answering it right now, for the mirror's `decidedBy`. */
  resolvingBy?: 'lead' | 'user';
}

interface SessionRef {
  missionId: string;
  role: MissionRole;
  builderId?: string;
}

export class MissionService implements MissionHooks, MissionToolHandler {
  private readonly records = new Map<string, MissionRecord>();
  private readonly bySession = new Map<string, SessionRef>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly opLocks = new Map<string, Promise<unknown>>();
  private readonly approvals = new Map<string, PendingApproval>();
  /** Requests resolved before their routing finished; they must not reach the Lead afterwards. */
  private readonly resolvedEarly = new Set<string>();
  private readonly delivery: MissionDeliveryQueue;
  private readonly lastAssistant = new Map<string, string>();
  private readonly finishing = new Set<string>();
  /** Missions whose repository checks are running, with the way to stop them. */
  private readonly checking = new Map<string, AbortController>();
  /** Issue→PR missions whose draft PR's CI is being watched. */
  private readonly ciTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** `assignments:create` idempotency: requests still starting, and what each key created this run. */
  private readonly creating = new Map<string, Promise<AssignmentCreated>>();
  private readonly createdByKey = new Map<string, AssignmentCreated>();
  /** A remote issue can outlive a failed local Lead setup. Reuse the URL on a form retry. */
  private readonly pendingIssueByKey = new Map<string, { payload: string; url: string } | UnconfirmedIssueError>();
  private readonly unsubscribe: () => void;
  private disposed = false;

  constructor(private readonly deps: MissionServiceDeps) {
    this.delivery = new MissionDeliveryQueue({
      sessions: deps.sessions,
      getRecord: (id) => this.records.get(id),
      mutate: (id, fn) => this.mutate(id, fn),
      log: deps.log,
      deliveryDelayMs: deps.deliveryDelayMs
    });
    this.unsubscribe = deps.sessions.subscribe((env) => this.onEvent(env));
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.delivery.dispose();
    for (const controller of this.checking.values()) controller.abort();
    for (const timer of this.ciTimers.values()) clearTimeout(timer);
    this.ciTimers.clear();
  }

  private gitActionDeps(): MissionGitActionsDeps {
    return {
      getRecord: (id) => this.records.get(id),
      mutate: (id, fn) => this.mutate(id, fn),
      enqueue: (id, target, entry) => this.delivery.enqueue(id, target, entry),
      scheduleDelivery: (id, target) => this.delivery.schedule(id, target),
      refreshGitState: (sessionId) => this.deps.sessions.refreshGitState(sessionId),
      log: this.deps.log,
      landWaitMs: this.deps.landWaitMs
    };
  }

  private leadSetupDeps(): LeadSetupDeps {
    return {
      sessions: this.deps.sessions,
      recordFile: (leadId) => this.recordFile(leadId),
      writeRecord: (record) => this.writeRecord(record),
      registerAndStart: (record, input, logMessage) => {
        this.records.set(record.id, record);
        this.index(record);
        this.deps.log('info', logMessage);
        const brief = input.text?.trim();
        // The request's first line: a queue row has room for more than the sidebar's placeholder.
        this.reportAssignment(record.id, (port) => port.missionChanged(record, { title: brief?.split('\n', 1)[0]?.trim() || this.leadTitle(record), ...(brief ? { brief } : {}) }));
        this.sendFirst(record.leadId, input);
      },
      log: this.deps.log
    };
  }

  // -------------------------------------------------------------------------------------------
  // Public API (IPC)

  /** `mission:start`: the session becomes the Lead (empty) or hands its conversation to a new Lead. */
  async start(
    req: { sessionId: string; input: UserInput },
    opts: { uncommittedAtStart?: boolean; baseBranch?: string | null; preset?: MissionPreset; brief?: MissionRecord['brief']; assignmentKey?: string; sourceSessionId?: string } = {}
  ): Promise<{ leadId: string }> {
    const { sessions } = this.deps;
    const source = sessions.get(req.sessionId);
    if (!source) throw new Error('Session not found');
    if (source.mission) throw new Error('This session is already part of a mission.');
    if (source.archived) throw new Error('Unarchive the session before starting a mission in it.');
    const harness = HARNESS_BY_ID[source.config.harness];
    if (!missionSupport(source.config.harness).lead) {
      throw new Error(`${harness?.name ?? source.config.harness} cannot lead a mission. Start it from a Claude, Codex, Pi or native session.`);
    }
    const text = req.input.text?.trim() ?? '';
    if (!text) throw new Error('Mission mode needs a task: write what the mission should do.');
    const items = await sessions.transcript(source.id);
    const empty = !items.some((i) => i.kind === 'user' || i.kind === 'assistant');
    const projectRoot = source.config.projectRoot;
    const git = !!(await gitRoot(projectRoot));
    const missionId = shortId('m_');
    const slug = branchNameFromText(text) || 'mission';
    const input: UserInput = { text: req.input.text, ...(req.input.images?.length ? { images: req.input.images } : {}), ...(req.input.files?.length ? { files: req.input.files } : {}) };
    return empty
      ? adoptLeadSession(this.leadSetupDeps(), source, { missionId, projectRoot, git, slug, input, ...opts })
      : forkLeadSession(this.leadSetupDeps(), source, { missionId, projectRoot, git, slug, input });
  }

  /**
   * `sessions:create` with `mission: true` (New Session with Mission on). The session is created
   * without its prompt, so no runtime starts before it is a Lead; the normal path makes its
   * `mission/<slug>` worktree, which the Lead then owns. The prompt goes out once it leads.
   */
  async createLead(req: CreateSessionRequest, extra: { preset?: MissionPreset; brief?: MissionRecord['brief']; assignmentKey?: string; sourceSessionId?: string; pinnedBase?: { sha: string; branch?: string } } = {}): Promise<SessionMeta> {
    const { pinnedBase, ...mission } = extra;
    const startPoint = pinnedBase?.sha ?? req.worktreeBase;
    const baseBranch = pinnedBase ? pinnedBase.branch ?? null : req.worktreeBase;
    const prompt = req.initialPrompt?.trim() ?? '';
    if (!prompt) throw new Error('Mission mode needs a task: write what the mission should do.');
    if (!HARNESS_BY_ID[req.config?.harness]) throw new Error('Unknown harness');
    if (!missionSupport(req.config.harness).lead) throw new Error(`${HARNESS_BY_ID[req.config.harness].name} cannot lead a mission.`);
    if (req.goal?.trim()) throw new Error('A mission cannot run a goal; the Lead drives the work.');
    if (req.checkoutBranch) throw new Error('A mission starts on its own mission branch; it cannot check out an existing one.');
    const root = await gitRoot(req.config.projectRoot);
    const status = root ? await statusPorcelain(root) : undefined;
    const meta = await this.deps.sessions.create({
      config: { ...req.config, permissionMode: 'plan', fastMode: false, useWorktree: !!root, ...(root ? { branchPrefix: MISSION_BRANCH_PREFIX } : {}) },
      ...(req.title?.trim() ? { title: req.title } : {}),
      ...(root ? { worktreeName: req.worktreeName?.trim() || branchNameFromText(prompt) || undefined } : {}),
      ...(root && startPoint ? { worktreeBase: startPoint } : {})
    });
    try {
      await this.start(
        { sessionId: meta.id, input: { text: prompt, ...(req.initialImages?.length ? { images: req.initialImages } : {}), ...(req.initialFiles?.length ? { files: req.initialFiles } : {}) } },
        { uncommittedAtStart: status?.ok ? !status.clean : false, ...(baseBranch !== undefined ? { baseBranch } : {}), ...mission }
      );
    } catch (e) {
      await this.deps.sessions.delete(meta.id, !!meta.worktreeBranch).catch(() => undefined);
      throw e;
    }
    return this.deps.sessions.get(meta.id) ?? meta;
  }

  /**
   * `assignments:create`: an Issue→PR Assignment and the mission that carries it out. The same
   * idempotency key always answers with the first Assignment it created, so a retried request never
   * starts a second mission. The repository must have a check policy with a required check
   * (an investigation, which never publishes, need not).
   */
  async createAssignment(req: AssignmentCreateRequest, handoff?: { sourceSessionId: string }): Promise<AssignmentCreated> {
    // Only the host may supply a handoff. Its retry keys cannot overlap the desktop form's keys.
    const key = handoff
      ? `chat:${createHash('sha256').update(JSON.stringify([handoff.sourceSessionId, req.idempotencyKey])).digest('hex')}`
      : req.idempotencyKey;
    const inFlight = this.creating.get(key);
    if (inFlight) return inFlight;
    const projected = this.deps.assignments?.forKey?.(key);
    if (projected) return projected;
    // The Mission is saved before its Assignment projection. Replay the projection, not the Lead.
    const saved = [...this.records.values()].find((record) => record.assignmentKey === key);
    if (saved) {
      if (handoff) {
        if (this.deps.sessions.get(saved.leadId)?.mission?.missionId !== saved.id) {
          throw new Error('The saved Assignment Lead could not be restored. Restart the app to retry recovery.');
        }
        await this.requireHandoffLink(saved);
      } else {
        this.reportAssignment(saved.id, (port) => port.missionChanged(saved, { title: this.leadTitle(saved) }));
      }
      return { leadId: saved.leadId, missionId: saved.id };
    }
    const known = this.createdByKey.get(key);
    if (known) return known;
    const run = this.createAssignmentOnce(req, key, handoff?.sourceSessionId).then(async (created) => {
      if (handoff) {
        const record = this.records.get(created.missionId);
        if (!record) throw new Error('The Assignment Lead is no longer available.');
        await this.requireHandoffLink(record);
      }
      this.createdByKey.set(key, created);
      this.pendingIssueByKey.delete(key);
      return created;
    });
    this.creating.set(key, run);
    try {
      return await run;
    } finally {
      this.creating.delete(key);
    }
  }

  /** Do not acknowledge a chat handoff (or remove its Lead) until the link survives on its own. */
  private async requireHandoffLink(record: MissionRecord): Promise<void> {
    const port = this.deps.assignments;
    const key = record.assignmentKey;
    if (!key) throw new Error('The chat handoff is missing its saved retry key.');
    if (port?.forKey?.(key)?.missionId === record.id) return;
    port?.missionChanged(record, { title: this.leadTitle(record) });
    await port?.idle?.();
    if (port?.forKey?.(key)?.missionId !== record.id) throw new Error('The Assignment link was not saved. Retry after Assignment storage is available.');
  }

  private async createAssignmentOnce(req: AssignmentCreateRequest, assignmentKey: string, sourceSessionId?: string): Promise<AssignmentCreated> {
    let config = req.config;
    if (sourceSessionId !== undefined) {
      const source = this.deps.sessions.get(sourceSessionId);
      if (!source || source.mission || source.archived) throw new Error('A chat handoff needs an active ordinary source session.');
      const [sourceRoot, requestedRoot] = await Promise.all([
        realpath(source.config.projectRoot), realpath(req.config.projectRoot)
      ]).catch(() => []);
      if (!sourceRoot || !requestedRoot || !samePath(sourceRoot, requestedRoot)) {
        throw new Error('A chat handoff must start in the same project as its source session.');
      }
      // Use the resolved folder for the launch, not a request alias that can be redirected.
      config = { ...config, projectRoot: sourceRoot };
    }
    const brief = req.brief.trim();
    if (!brief) throw new Error('An Assignment needs a request: say what it should do.');
    const variant = req.variant ?? 'feature';
    const root = await gitRoot(config.projectRoot);
    if (!root) throw new Error('An Issue→PR Assignment needs a git repository.');
    let pinnedBase: { sha: string; branch?: string } | undefined;
    if (variant !== 'investigate') {
      // Keep the worktree on this commit even if HEAD moves while GitHub is creating an issue.
      const head = await currentHead(root);
      if (!head.ok) throw new Error(head.error);
      pinnedBase = head;
      const policy = await readCheckPolicy(root, head.sha);
      if (policy.kind === 'none') throw new Error(`This assignment needs the repository's check policy (${POLICY_PATH}) committed with at least one required check. A GitHub issue is not required.`);
      if (policy.kind === 'invalid') throw new Error(`The repository's check policy cannot be used: ${policy.error}`);
      if (!policy.policy.checks.some((c) => c.required)) throw new Error(`The repository's check policy (${POLICY_PATH}) has no required check.`);
      if (!this.deps.evidenceDir) throw new Error('This app cannot run repository checks.');
    }
    const criteria = (req.criteria ?? []).map((c) => c.trim()).filter(Boolean);
    let issueUrl = req.issueUrl;
    if (!sourceSessionId && !issueUrl && req.createIssue && variant !== 'investigate') {
      if (!missionSupport(req.config.harness).lead) throw new Error('Select a harness that can lead an assignment.');
      const title = (req.title?.trim() || brief.split('\n', 1)[0]?.trim() || brief).slice(0, 120);
      const payload = JSON.stringify([root, title, brief, criteria]);
      const pending = this.pendingIssueByKey.get(assignmentKey);
      if (pending instanceof UnconfirmedIssueError) throw pending;
      if (pending && pending.payload !== payload) throw new Error(`This form already created ${pending.url} for the original request. Paste that URL to link it explicitly or turn off issue creation.`);
      try {
        issueUrl = pending?.url ?? await createAssignmentIssue(root, title, brief, criteria);
        this.pendingIssueByKey.set(assignmentKey, { payload, url: issueUrl });
      } catch (e) {
        if (e instanceof UnconfirmedIssueError) this.pendingIssueByKey.set(assignmentKey, e);
        throw e;
      }
    }
    const preset: MissionPreset = { id: 'issue_pr', version: ISSUE_PR_VERSION, variant };
    const prompt = [brief, ...(issueUrl ? ['', `Issue: ${issueUrl}`] : []), ...(criteria.length ? ['', 'Acceptance criteria:', ...criteria.map((c) => `- ${c}`)] : [])].join('\n');
    try {
      const meta = await this.createLead(
        { config, initialPrompt: prompt, ...(req.title?.trim() ? { title: req.title } : {}) },
        { preset, brief: { text: brief, ...(criteria.length ? { criteria } : {}), ...(issueUrl ? { issueUrl } : {}) }, assignmentKey, pinnedBase, ...(sourceSessionId ? { sourceSessionId } : {}) }
      );
      const missionId = meta.mission?.missionId;
      if (!missionId) throw new Error('The mission did not start.');
      return { leadId: meta.id, missionId };
    } catch (e) {
      const createdIssue = this.pendingIssueByKey.get(assignmentKey);
      if (createdIssue && !(createdIssue instanceof UnconfirmedIssueError)) throw new Error(`Created ${createdIssue.url}, but the assignment did not start. Retrying the same request in this form reuses the issue. ${errorMessage(e)}`, { cause: e });
      throw e;
    }
  }

  /** `mission:get`: the mission a Lead or Builder session belongs to. */
  get(sessionId: string): MissionView | null {
    const ref = this.refOf(sessionId);
    const record = ref ? this.records.get(ref.missionId) : undefined;
    return record ? missionView(record) : null;
  }

  /** `mission:stop`: stops every runtime, keeps unmerged work, cleans what landed. */
  async stop(leadId: string): Promise<MissionView> {
    const record = this.leadRecord(leadId);
    if (OVER.has(record.state)) return missionView(record);
    const now = Date.now();
    const after = await this.mutate(record.id, (d) => {
      d.state = 'stopped';
      for (const b of d.builders) if (isActive(b)) Object.assign(b, { state: 'stopped' as const, endedAt: now });
      d.inbox = { lead: [], builders: {} };
      d.checksBlockedUntilUser = [];
      if (d.review?.status === 'requested') d.review.status = 'abandoned';
      return structuredClone(d);
    });
    this.dropMissionApprovals(record.id);
    this.revokeAll(after);
    this.abortChecks(record.id);
    await Promise.allSettled([after.leadId, ...after.builders.filter((b) => !b.cleaned).map((b) => b.sessionId), ...this.reviewerSession(after)].map((id) => this.deps.sessions.stop(id)));
    this.deps.sessions.note(after.leadId, 'Mission stopped. No Builder runs; unmerged work stays on its branch.');
    void cleanMissionBuilders(this.gitActionDeps(), after.id, (b) => !!b.worktree && (!!b.landed || !!b.accepted));
    return missionView(this.records.get(record.id) ?? after);
  }

  /** `mission:resume`: interrupted missions only, by the user. One host message to the Lead. */
  async resume(leadId: string): Promise<MissionView> {
    const record = this.leadRecord(leadId);
    if (record.state !== 'interrupted') throw new Error('Only an interrupted mission can be resumed.');
    const leftovers = record.inbox.lead;
    const text = [
      resumeMessage({
        cause: 'restart',
        builders: record.builders.map((b) => ({ id: b.id, index: b.index, title: b.title, state: b.interruptedFrom ?? b.state, ownWorktree: !!b.worktree, branch: b.worktree?.branch, landed: b.landed, accepted: b.accepted })),
        ...(record.pr?.url ? { prUrl: record.pr.url } : {})
      }),
      // A crash can precede the first transcript entry, so resume from the saved request too.
      ...(record.sourceSessionId && record.brief ? [
        'Saved Assignment brief:', record.brief.text,
        ...(record.brief.issueUrl ? [`Issue: ${record.brief.issueUrl}`] : []),
        ...(record.brief.criteria?.length ? ['Acceptance criteria:', ...record.brief.criteria.map((c) => `- ${c}`)] : [])
      ] : []),
      ...(leftovers.length ? ['Messages that arrived before the restart:', ...leftovers.map((e) => e.text)] : [])
    ].join('\n\n');
    if (!this.delivery.isIdle(leadId)) {
      // Never steer: a busy Lead gets the Resume message at its next idle boundary.
      await this.mutate(record.id, (d) => {
        d.state = 'running';
        d.inbox.lead = [makeInboxEntry('resume', text)];
      });
      this.delivery.schedule(record.id, 'lead');
      return missionView(this.records.get(record.id)!);
    }
    await this.mutate(record.id, (d) => {
      d.state = 'running';
      d.inbox.lead = [];
    });
    try {
      await this.deps.sessions.sendHost(leadId, text, { kind: 'resume' });
    } catch (e) {
      await this.mutate(record.id, (d) => {
        d.state = 'interrupted';
        d.inbox.lead = leftovers;
      }).catch(() => undefined);
      throw e;
    }
    return missionView(this.records.get(record.id)!);
  }

  /**
   * Startup: loads every Lead's record. A mission that was running is now interrupted and its
   * working Builders stopped; nothing is sent to any session.
   */
  async recover(): Promise<void> {
    for (const meta of this.deps.sessions.list({ refreshGit: false })) {
      // One unreadable or failing mission must not keep the others from loading.
      try {
        if (meta.mission?.role === 'lead') {
          await this.recoverOne(meta as SessionMeta & { mission: NonNullable<SessionMeta['mission']> });
        } else if (!meta.mission && meta.config.branchPrefix === MISSION_BRANCH_PREFIX) {
          await this.recoverPreparedHandoff(meta);
        }
      } catch (e) {
        this.deps.log('warn', `mission: could not recover the mission led by ${meta.id}: ${errorMessage(e)}`);
      }
    }
    if (this.records.size) this.deps.log('info', `mission: loaded ${this.records.size} mission record(s)`);
  }

  /** A crash can leave the saved handoff on the dedicated Session before its Lead role is saved. */
  private async recoverPreparedHandoff(meta: SessionMeta): Promise<void> {
    const raw = await readJson<Partial<MissionRecord> | null>(this.recordFile(meta.id), null, { log: this.deps.log });
    if (!raw || typeof raw.id !== 'string' || typeof raw.sourceSessionId !== 'string' || raw.sourceSessionId === meta.id ||
        typeof raw.assignmentKey !== 'string' || !/^chat:[a-f0-9]{64}$/.test(raw.assignmentKey) ||
        raw.preset?.id !== 'issue_pr' || raw.leadWorktree !== meta.cwd || raw.projectRoot !== meta.config.projectRoot) return;
    const mission = { missionId: raw.id, role: 'lead', state: 'interrupted' } as const;
    const candidate = { ...meta, mission };
    const record = parseMissionRecord(raw, candidate);
    if (!record) return;
    const next: MissionRecord = { ...record, state: 'interrupted', updatedAt: Date.now() };
    this.records.set(next.id, next);
    await this.deps.sessions.adoptMissionSession(meta.id, { mission, permissionMode: 'plan' });
    this.sync(undefined, next);
  }

  private async recoverOne(meta: SessionMeta & { mission: NonNullable<SessionMeta['mission']> }): Promise<void> {
    const raw = await readJson<unknown>(this.recordFile(meta.id), null, { log: this.deps.log });
    const record = parseMissionRecord(raw, meta);
    if (!record) {
      this.deps.log('warn', `mission: no readable record for Lead ${meta.id}; it no longer runs a mission`);
      if (meta.mission.state !== 'stopped' && meta.mission.state !== 'ended') this.deps.sessions.setMission(meta.id, { state: 'stopped' });
      return;
    }
    const next = structuredClone(record);
    if (next.state === 'running' || next.state === 'waiting_user') next.state = 'interrupted';
    for (const b of next.builders) {
      if (isActive(b)) Object.assign(b, { interruptedFrom: b.state, state: 'stopped' as const });
    }
    // The Builders' runtimes are gone; what the Lead had queued for them is the Lead's to redo.
    next.inbox.builders = {};
    // Permission requests died with their runtimes.
    next.inbox.lead = next.inbox.lead.filter((e) => e.kind !== 'approval');
    // Issue→PR: a review, check run or publish cut short by the restart is redone by the next
    // finish_mission (publishing finds an existing PR by its branch). Nothing restarts by itself.
    if (next.review?.status === 'requested') next.review.status = 'abandoned';
    if (next.stage === 'reviewing' || next.stage === 'verifying' || next.stage === 'publishing') next.stage = 'working';
    if (JSON.stringify(next) !== JSON.stringify(record)) {
      next.updatedAt = Date.now();
      try {
        await this.writeRecord(next);
      } catch (e) {
        // Interrupted is the conservative state either way: nothing dispatches until Resume, and
        // the next start turns the stale on-disk `running` into `interrupted` again.
        this.deps.log('warn', `mission ${record.id}: could not save its restart state: ${errorMessage(e)}`);
      }
    }
    this.records.set(next.id, next);
    this.sync(undefined, next);
    // A draft PR's CI wait outlives the app: pick it up where it was.
    if (next.stage === 'ci' && next.pr && next.ci && !next.ci.timedOut && !OVER.has(next.state)) this.watchCi(next.id);
  }

  /**
   * Startup housekeeping: Builder worktrees of ended or stopped missions are removed once landed or
   * accepted (unmerged work is kept and logged); orphan `mission/*` worktrees are only reported.
   */
  async sweep(): Promise<void> {
    for (const record of [...this.records.values()]) {
      if (!OVER.has(record.state) || !record.git) continue;
      await cleanMissionBuilders(this.gitActionDeps(), record.id, (b) => !!b.worktree && !b.cleaned);
    }
    try {
      for (const orphan of await orphanMissionWorktrees([...this.records.values()])) {
        this.deps.log('info', `mission: worktree ${orphan.path} (${orphan.branch}) belongs to no mission; it was left in place`);
      }
    } catch (e) {
      this.deps.log('debug', `mission: orphan worktree scan failed: ${errorMessage(e)}`);
    }
  }

  /** The gateway's live identity check: sessions of a mission that is not over. */
  identity(sessionId: string): MissionSessionIdentity | null {
    const meta = this.deps.sessions.get(sessionId);
    const m = meta?.mission;
    if (!meta || !m || meta.archived) return null;
    const record = this.records.get(m.missionId);
    if (!record || OVER.has(record.state)) return null;
    if (m.role === 'lead') return record.leadId === sessionId ? { missionId: record.id, role: 'lead' } : null;
    if (m.role === 'reviewer') return record.review?.sessionId === sessionId ? { missionId: record.id, role: 'reviewer' } : null;
    const b = record.builders.find((x) => x.sessionId === sessionId);
    return b && b.state !== 'stopped' && !b.accepted ? { missionId: record.id, role: 'builder' } : null;
  }

  // -------------------------------------------------------------------------------------------
  // MissionHooks

  gateway(): MissionGatewayPort | undefined {
    return this.deps.gateway?.();
  }

  async instructions(meta: SessionMeta): Promise<string | undefined> {
    const m = meta.mission;
    const record = m ? this.records.get(m.missionId) : undefined;
    if (!m || !record) return undefined;
    const builder = m.role === 'builder' ? record.builders.find((b) => b.sessionId === meta.id) : undefined;
    if (m.role === 'builder' && !builder) return undefined;
    if (m.role === 'reviewer' && record.review?.sessionId !== meta.id) return undefined;
    // The user's add-ons are for the Lead and Builders; the Reviewer judges by the built-in prompt.
    const addOn = m.role === 'reviewer' ? undefined : await this.deps.appInstructions?.mission(m.role).catch(() => undefined);
    const ctx: MissionPromptContext = {
      missionId: record.id,
      git: record.git,
      leadWorktree: record.leadWorktree,
      ...(record.leadBranch ? { leadBranch: record.leadBranch } : {}),
      ...(record.baseBranch ? { baseBranch: record.baseBranch } : {}),
      ...(record.preset ? { preset: record.preset } : {}),
      limits: { builders: MISSION_LIMITS.builders, failedChecks: MISSION_LIMITS.failedChecks },
      ...(builder ? { builder: { index: builder.index, title: builder.title, ownWorktree: !!builder.worktree, worktree: builder.worktree?.path, branch: builder.worktree?.branch } } : {})
    };
    const text = composeMissionInstructions(m.role, addOn, ctx);
    const extra = m.role === 'lead' ? leadMissionContext(record) : '';
    return extra ? beforeRecap(text, extra) : text;
  }

  async routeApproval(meta: SessionMeta, request: ApprovalRequest): Promise<ApprovalMissionRoute> {
    const ref = this.refOf(meta.id);
    const record = ref?.builderId ? this.records.get(ref.missionId) : undefined;
    const builder = record?.builders.find((b) => b.id === ref!.builderId);
    if (!record || !builder || OVER.has(record.state)) return { route: 'user', reason: 'is not part of a running mission', status: 'with_user' };
    const roots = [record.leadWorktree, ...record.builders.filter((b) => b.worktree && !b.cleaned).map((b) => b.worktree!.path)];
    const decided = await classifyBuilderRequest(request, roots, { cwd: builder.cwd || meta.cwd });
    const route: ApprovalMissionRoute = decided.route === 'lead' ? { route: 'lead', status: 'with_lead' } : { route: 'user', reason: decided.reason, status: 'with_user' };
    if (this.resolvedEarly.delete(request.id)) return route;
    this.approvals.set(request.id, { missionId: record.id, builderId: builder.id, sessionId: meta.id, request: { ...request, mission: route } });
    try {
      await this.delivery.enqueue(record.id, 'lead', { kind: 'approval', builderId: builder.id, requestId: request.id, text: approvalPromptText(builder, request, route) });
    } catch (e) {
      // The Lead cannot be told, so the request must not wait on it.
      this.deps.log('warn', `mission ${record.id}: could not queue ${request.id} for the Lead: ${errorMessage(e)}`);
      const fallback: ApprovalMissionRoute = { route: 'user', reason: route.reason ?? 'could not reach the Lead', status: 'with_user' };
      const pending = this.approvals.get(request.id);
      if (pending) pending.request = { ...pending.request, mission: fallback };
      return fallback;
    }
    return route;
  }

  async sessionRemoved(meta: SessionMeta): Promise<void> {
    const ref = this.refOf(meta.id);
    const record = ref ? this.records.get(ref.missionId) : undefined;
    if (!ref || !record) return;
    if (ref.role === 'lead') {
      if (record.sourceSessionId) await this.requireHandoffLink(record);
      const now = Date.now();
      let after = record;
      if (!OVER.has(record.state)) {
        try {
          after = await this.mutate(record.id, (d) => {
            d.state = 'stopped';
            for (const b of d.builders) if (isActive(b)) Object.assign(b, { state: 'stopped' as const, endedAt: now });
            d.inbox = { lead: [], builders: {} };
            return structuredClone(d);
          });
        } catch (e) {
          this.deps.log('warn', `mission ${record.id}: could not save the stop of a removed Lead: ${errorMessage(e)}`);
        }
      }
      this.dropMissionApprovals(record.id);
      this.revokeAll(after);
      this.abortChecks(record.id);
      this.reportAssignment(after.id, (port) => port.missionRemoved(after));
      await Promise.allSettled([...after.builders.map((b) => b.sessionId), ...this.reviewerSession(after)].map((id) => this.deps.sessions.stop(id)));
      for (const b of after.builders) if (b.state === 'stopped') this.deps.sessions.setMission(b.sessionId, { builderState: 'stopped' });
      // The record leaves with the Lead's session folder; clean what landed before it goes.
      const snapshot = structuredClone(after);
      this.forget(record.id);
      void (async () => {
        for (const b of snapshot.builders) {
          if (!b.worktree || b.cleaned || !(b.landed || b.accepted)) continue;
          const outcome = await cleanBuilderWorktree(snapshot, b).catch((e: unknown) => ({ removed: false, note: errorMessage(e) }));
          if (outcome.note) this.deps.log('info', `mission ${snapshot.id}: ${outcome.note}`);
        }
      })();
      return;
    }
    if (ref.role === 'reviewer') {
      // A review asked of it has no one to answer it now; the next finish starts a new Reviewer.
      const asked = record.review?.status === 'requested';
      await this.mutate(record.id, (d) => {
        if (d.review?.sessionId !== meta.id) return;
        delete d.review.sessionId;
        delete d.inbox.builders[REVIEWER_TARGET];
        if (d.review.status === 'requested') {
          d.review.status = 'abandoned';
          d.stage = 'working';
        }
      }).catch((e) => this.deps.log('warn', `mission ${record.id}: could not save the removal of the Reviewer: ${errorMessage(e)}`));
      this.bySession.delete(meta.id);
      if (asked && DELIVERING.has(record.state)) await this.tellLead(record.id, 'The Reviewer was removed by the user before it gave a verdict. Call finish_mission to ask a new Reviewer, or tell the user.');
      return;
    }
    const builder = record.builders.find((b) => b.id === ref.builderId);
    if (!builder) return;
    const wasActive = isActive(builder);
    try {
      await this.mutate(record.id, (d) => {
        const b = d.builders.find((x) => x.id === builder.id)!;
        if (isActive(b)) Object.assign(b, { state: 'stopped' as const, endedAt: Date.now() });
        delete d.inbox.builders[b.id];
        if (wasActive && DELIVERING.has(d.state)) d.inbox.lead.push(makeInboxEntry('stopped', `${who(b)} "${b.title}" was removed by the user and no longer runs.`, { builderId: b.id }));
      });
    } catch (e) {
      this.deps.log('warn', `mission ${record.id}: could not save the removal of ${builder.id}: ${errorMessage(e)}`);
    }
    for (const [id, p] of this.approvals) if (p.sessionId === meta.id) this.approvals.delete(id);
    if (wasActive) this.delivery.schedule(record.id, 'lead');
    if (builder.worktree && !builder.cleaned && (builder.landed || builder.accepted)) void cleanMissionBuilders(this.gitActionDeps(), record.id, (b) => b.id === builder.id);
  }

  gitState(meta: SessionMeta, state: BranchGitState): void {
    if (meta.mission?.role !== 'lead' || (!state.merged && !state.closed)) return;
    const record = this.records.get(meta.mission.missionId);
    if (!record || record.leadId !== meta.id || !record.pr || record.state === 'ended') return;
    void this.end(record.id, state.merged ? 'merged' : 'closed').catch((e) => this.deps.log('warn', `mission ${record.id}: ending after the PR closed failed: ${errorMessage(e)}`));
  }

  // -------------------------------------------------------------------------------------------
  // Tools

  async call(call: MissionToolCall): Promise<MissionToolResult> {
    try {
      const record = this.records.get(call.missionId);
      if (!record || OVER.has(record.state)) return { text: 'This mission is over; the Mission tools no longer apply.', isError: true };
      if (call.role === 'lead') {
        if (record.leadId !== call.sessionId) return { text: 'This session does not lead this mission.', isError: true };
        return await this.leadTool(record.id, call);
      }
      if (call.role === 'reviewer') {
        if (record.review?.sessionId !== call.sessionId) return { text: 'This session is not this mission’s Reviewer.', isError: true };
        return await this.reviewerTool(record.id, call);
      }
      const builder = record.builders.find((b) => b.sessionId === call.sessionId);
      if (!builder) return { text: 'This session is not one of this mission’s Builders.', isError: true };
      return await this.builderTool(record.id, builder.id, call);
    } catch (e) {
      if (e instanceof Refusal) return { text: e.message, isError: true };
      if (e instanceof RecordWriteError) return { text: `The mission record could not be saved (${e.message}), so nothing changed. Try again.`, isError: true };
      this.deps.log('warn', `mission ${call.missionId}: ${call.tool} failed: ${errorMessage(e)}`);
      return { text: `${call.tool} failed: ${errorMessage(e)}`, isError: true };
    }
  }

  private async leadTool(missionId: string, call: MissionToolCall): Promise<MissionToolResult> {
    switch (call.tool) {
      case 'start_builder': return this.serialOp(missionId, () => this.startBuilder(missionId, call.args as MissionToolArgs['start_builder']));
      case 'message_builder': return this.serialOp(missionId, () => this.messageBuilder(missionId, call.args as MissionToolArgs['message_builder']));
      case 'answer_request': return this.answerRequest(missionId, call.args as MissionToolArgs['answer_request']);
      case 'list_builders': return ok(missionRoster(this.records.get(missionId)!, false));
      case 'wait_for_builders': return ok(missionRoster(this.records.get(missionId)!, true));
      case 'builder_diff': return inspectBuilderGitView(this.records.get(missionId)!, (call.args as MissionToolArgs['builder_diff']).builderId, 'diff', (call.args as MissionToolArgs['builder_diff']).stat);
      case 'builder_log': return inspectBuilderGitView(this.records.get(missionId)!, (call.args as MissionToolArgs['builder_log']).builderId, 'log');
      case 'record_check': return this.recordCheck(missionId, call.args as MissionToolArgs['record_check']);
      case 'run_checks': return this.serialOp(missionId, () => this.runChecksTool(missionId));
      case 'accept_builder': return this.serialOp(missionId, () => this.acceptBuilder(missionId, (call.args as MissionToolArgs['accept_builder']).builderId));
      case 'stop_builder': return this.serialOp(missionId, () => this.stopBuilder(missionId, (call.args as MissionToolArgs['stop_builder']).builderId));
      case 'finish_mission': return this.serialOp(missionId, () => this.finishMission(missionId, call.args as MissionToolArgs['finish_mission']));
      default: return { text: 'Unknown Mission tool for a Lead.', isError: true };
    }
  }

  private async builderTool(missionId: string, builderId: string, call: MissionToolCall): Promise<MissionToolResult> {
    const builder = findBuilder(this.records.get(missionId)!, builderId);
    if (builder.state === 'stopped' || builder.accepted) refuse('The Lead stopped or accepted your task; there is nothing more to report.');
    switch (call.tool) {
      case 'ask_lead': return this.askLead(missionId, builderId, (call.args as MissionToolArgs['ask_lead']).question);
      case 'report_done': return this.reportDone(missionId, builderId, call.args as MissionToolArgs['report_done']);
      case 'report_blocked': return this.reportBlocked(missionId, builderId, (call.args as MissionToolArgs['report_blocked']).reason);
      case 'land_on_lead': return landBuilderOnLead(this.gitActionDeps(), missionId, builderId);
      default: return { text: 'Unknown Mission tool for a Builder.', isError: true };
    }
  }

  private async startBuilder(missionId: string, args: MissionToolArgs['start_builder']): Promise<MissionToolResult> {
    const record = this.dispatchable(missionId);
    const active = record.builders.filter(isActive);
    if (active.length >= MISSION_LIMITS.builders) {
      refuse(`At most ${MISSION_LIMITS.builders} Builders run at once, and ${active.map((b) => who(b)).join(', ')} are still on their tasks. Wait for one to report, then accept or stop it before starting another.`);
    }
    const lead = this.deps.sessions.get(record.leadId);
    if (!lead) refuse('The Lead session is gone.');
    const spec = resolveBuilderSpec(lead!, this.deps.settings());
    const index = record.builders.reduce((n, b) => Math.max(n, b.index), 0) + 1;
    const id = `b${index}`;
    const own = record.git && args.own_worktree === true;
    let cwd = record.leadWorktree;
    let startSha: string | undefined;
    let worktree: BuilderRecord['worktree'];
    if (own) {
      if (!record.leadBranch) refuse('The Lead has no branch to start a Builder worktree from.');
      const wt = await createBuilderWorktree(record.projectRoot, record.leadBranch!, index);
      if (!wt.ok) refuse(wt.error);
      const made = wt as Extract<typeof wt, { ok: true }>;
      cwd = made.path;
      startSha = made.startSha;
      worktree = { path: made.path, branch: made.branch };
    } else if (record.git) {
      const head = await currentHead(record.leadWorktree);
      if (head.ok) startSha = head.sha;
    }
    let meta: SessionMeta;
    try {
      meta = await this.deps.sessions.createMissionSession({
        config: { ...spec.config, projectRoot: record.projectRoot, useWorktree: !!worktree, ...(worktree ? { branchPrefix: MISSION_BRANCH_PREFIX } : {}) },
        title: args.title.trim(),
        cwd,
        ...(worktree ? { worktreeBranch: worktree.branch } : {}),
        mission: { missionId, role: 'builder', leadId: record.leadId, builderIndex: index, builderState: 'working' }
      });
    } catch (e) {
      if (worktree) await removeMissionWorktree(record, worktree, this.deps.log);
      return refuse(`The Builder could not be created: ${errorMessage(e)}`);
    }
    const builder: BuilderRecord = {
      id, sessionId: meta.id, index, title: args.title.trim(), task: args.task, state: 'working', harness: spec.config.harness, cwd,
      ...(startSha ? { startSha } : {}), ...(worktree ? { worktree } : {}), failedChecks: 0, startedAt: Date.now()
    };
    const kickoff = kickoffMessage({ role: 'builder', title: builder.title, task: args.task, git: record.git, ownWorktree: !!worktree, worktree: cwd, ...(worktree ? { branch: worktree.branch } : {}), ...(record.leadBranch ? { leadBranch: record.leadBranch } : {}) });
    try {
      await this.mutate(missionId, (d) => {
        if (!DISPATCHING.has(d.state)) refuse('The mission stopped while the Builder was being created.');
        d.builders.push(builder);
        d.inbox.builders[id] = [makeInboxEntry('kickoff', kickoff, { builderId: id })];
        if (d.state === 'pr_open' || d.state === 'done_local') d.state = 'running';
      });
    } catch (e) {
      await this.deps.sessions.delete(meta.id).catch(() => undefined);
      if (worktree) await removeMissionWorktree(record, worktree, this.deps.log);
      throw e;
    }
    this.delivery.schedule(missionId, id);
    const where = worktree ? `in its own worktree ${worktree.path} on ${worktree.branch}` : record.git ? `in your worktree ${record.leadWorktree}` : `in ${record.leadWorktree}`;
    return ok(`Started ${who(builder)} "${builder.title}" (session ${meta.id}) ${where}, on ${HARNESS_BY_ID[spec.config.harness].name}. It works in the background: end your turn, and the app messages you when it reports, asks or fails.`);
  }

  private async messageBuilder(missionId: string, args: MissionToolArgs['message_builder']): Promise<MissionToolResult> {
    const record = this.dispatchable(missionId);
    const builder = findBuilder(record, args.builderId);
    if (builder.accepted) refuse(`${who(builder)} was accepted; start a new Builder for more work.`);
    if (record.checksBlockedUntilUser?.includes(builder.id)) {
      refuse(`${who(builder)} failed ${MISSION_LIMITS.failedChecks} checks on its task. Ask the user how to proceed; you can message it again after the user replies.`);
    }
    if (builder.state === 'stopped' && record.builders.filter(isActive).length >= MISSION_LIMITS.builders) {
      refuse(`${who(builder)} is stopped, and ${MISSION_LIMITS.builders} Builders are already running; accept or stop one first.`);
    }
    await this.mutate(missionId, (d) => {
      const b = findBuilder(d, builder.id);
      (d.inbox.builders[b.id] ??= []).push(makeInboxEntry('from_lead', `Message from the Lead:\n\n${args.text}`, { builderId: b.id }));
      b.state = 'working';
      delete b.pendingQuestion;
      delete b.endedAt;
      if (d.state === 'pr_open' || d.state === 'done_local') d.state = 'running';
    });
    this.delivery.schedule(missionId, builder.id);
    return ok(`Queued for ${who(builder)}; it gets the message when it is between turns. End your turn: the app messages you when it reports or asks.`);
  }

  private async answerRequest(missionId: string, args: MissionToolArgs['answer_request']): Promise<MissionToolResult> {
    const pending = this.approvals.get(args.requestId);
    if (!pending || pending.missionId !== missionId) {
      refuse(`There is no pending request ${args.requestId} in this mission; it may have been answered already or its Builder stopped.`);
    }
    const p = pending!;
    const record = this.records.get(missionId)!;
    const builder = findBuilder(record, p.builderId);
    const route = p.request.mission ?? { route: 'user' as const, status: 'with_user' as const };
    const note = args.note?.trim() || undefined;
    if (args.decision === 'deny') {
      const option = p.request.options.find((o) => o.kind === 'deny') ?? p.request.options.find((o) => o.kind === 'cancel');
      p.resolvingBy = 'lead';
      await this.deps.sessions.resolveApproval(p.sessionId, p.request.id, { optionId: option?.id ?? 'deny', ...(note ? { note } : {}) }, 'lead');
      return ok(`Denied ${who(builder)}'s request "${p.request.title}". It is told to find another way${note ? ' and gets your note' : ''}.`);
    }
    if (route.route === 'lead') {
      // One-time allow only: the Lead never grants a lasting rule for the Builder.
      const option = p.request.options.find((o) => o.kind === 'allow');
      if (!option) refuse('This request has no one-time allow option; deny it or ask the user.');
      p.resolvingBy = 'lead';
      await this.deps.sessions.resolveApproval(p.sessionId, p.request.id, { optionId: option!.id, ...(note ? { note } : {}) }, 'lead');
      return ok(`Allowed ${who(builder)}'s request "${p.request.title}" once.`);
    }
    // Only the user may answer this one: the Lead's allow becomes its recommendation.
    const recommended: ApprovalMissionRoute = { route: 'user', ...(route.reason ? { reason: route.reason } : {}), status: 'with_user', recommendation: { verdict: 'allow', ...(note ? { note } : {}) } };
    await this.mutate(missionId, (d) => {
      if (d.state === 'running' || d.state === 'pr_open' || d.state === 'done_local') d.state = 'waiting_user';
    });
    this.deps.sessions.updateApprovalRoute(p.sessionId, p.request.id, recommended);
    p.request = { ...p.request, mission: recommended };
    p.mirrored = true;
    this.deps.sessions.emitHostItem(record.leadId, { id: p.request.id, kind: 'approval', ts: Date.now(), request: p.request });
    return ok(`Only the user can approve this request (it ${route.reason ?? 'needs the user'}). Your recommendation to allow it is shown to the user, and ${who(builder)} waits for their answer. End your turn.`);
  }

  private async recordCheck(missionId: string, args: MissionToolArgs['record_check']): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    const builder = findBuilder(record, args.builderId);
    if (args.passed) return ok(`Recorded: ${who(builder)}'s work passed your check.${builder.worktree && !builder.landed ? ' It still has to land on your branch before accept_builder.' : ' Call accept_builder when you are done with it.'}`);
    const failures = await this.mutate(missionId, (d) => {
      const b = findBuilder(d, builder.id);
      b.failedChecks += 1;
      if (b.failedChecks >= MISSION_LIMITS.failedChecks) {
        d.checksBlockedUntilUser = [...new Set([...(d.checksBlockedUntilUser ?? []), b.id])];
        if (d.state === 'running') d.state = 'waiting_user';
      }
      return b.failedChecks;
    });
    if (failures >= MISSION_LIMITS.failedChecks) {
      return ok(`That is failed check ${failures} on ${who(builder)}'s task. Stop and ask the user how to proceed (one question); message_builder is refused for it until the user replies.`);
    }
    return ok(`Recorded failed check ${failures} of ${MISSION_LIMITS.failedChecks} for ${who(builder)}. Send it back with message_builder, saying exactly what is missing.`);
  }

  private async acceptBuilder(missionId: string, builderId: string): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    const builder = findBuilder(record, builderId);
    if (builder.accepted) return ok(`${who(builder)} is already accepted.`);
    let extra = '';
    if (record.git && builder.worktree && !builder.cleaned) {
      const landed = await isLanded(record.leadWorktree, record.leadBranch ?? 'HEAD', builder.worktree.branch);
      if (!landed.ok) refuse(landed.error);
      if (!(landed as Extract<typeof landed, { ok: true }>).landed) refuse(`${who(builder)} has not landed its branch ${builder.worktree.branch} on yours yet; tell it to call land_on_lead first.`);
    } else if (record.git && !builder.worktree) {
      const status = await statusPorcelain(record.leadWorktree);
      if (status.ok && !status.clean) {
        const othersWorking = record.builders.some((b) => b.id !== builder.id && !b.worktree && isActive(b));
        const paths = status.entries.slice(0, 20).map((e) => e.path).join(', ');
        if (!othersWorking) refuse(`Your worktree has uncommitted changes (${paths}). Ask ${who(builder)} to commit its work (or discard what is not wanted) before you accept it.`);
        extra = ` Uncommitted changes remain in your worktree (${paths}); another Builder sharing it is still working.`;
      }
    }
    await this.mutate(missionId, (d) => {
      const b = findBuilder(d, builder.id);
      b.accepted = true;
      b.state = 'done';
      if (b.worktree) b.landed = true;
      b.endedAt = Date.now();
      delete d.inbox.builders[b.id];
    });
    await this.deps.sessions.stop(builder.sessionId).catch(() => undefined);
    this.deps.gateway?.()?.revoke(builder.sessionId);
    if (builder.worktree && !builder.cleaned) void cleanMissionBuilders(this.gitActionDeps(), missionId, (b) => b.id === builder.id);
    return ok(`Accepted ${who(builder)}; its session stopped${builder.worktree ? ' and its worktree is being removed' : ''}.${extra}`);
  }

  private async stopBuilder(missionId: string, builderId: string): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    const builder = findBuilder(record, builderId);
    if (builder.state === 'stopped') return ok(`${who(builder)} is already stopped.`);
    await this.mutate(missionId, (d) => {
      const b = findBuilder(d, builder.id);
      b.state = 'stopped';
      b.endedAt = Date.now();
      delete d.inbox.builders[b.id];
    });
    for (const [id, p] of this.approvals) if (p.sessionId === builder.sessionId) this.approvals.delete(id);
    await this.deps.sessions.stop(builder.sessionId).catch(() => undefined);
    this.deps.gateway?.()?.revoke(builder.sessionId);
    if (builder.worktree && !builder.cleaned && builder.landed) void cleanMissionBuilders(this.gitActionDeps(), missionId, (b) => b.id === builder.id);
    const kept = builder.worktree && !builder.landed ? ` Its unlanded work stays on ${builder.worktree.branch} in ${builder.worktree.path}.` : '';
    return ok(`Stopped ${who(builder)}.${kept}`);
  }

  private async finishMission(missionId: string, args: MissionToolArgs['finish_mission']): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    if (this.finishing.has(missionId)) refuse('The mission is already finishing; the app messages you when the push and PR are done.');
    const active = record.builders.filter(isActive);
    if (active.length) refuse(`These Builders are still on their tasks: ${active.map((b) => who(b)).join(', ')}. Accept or stop each one before finishing.`);
    if (!record.git) {
      const body = renderReport(args, { kind: 'local', reason: 'this folder is not a git repository; the work is in place' });
      await this.mutate(missionId, (d) => {
        d.state = 'done_local';
        d.report = body;
      });
      return ok(`The mission is finished; the work is in ${record.leadWorktree}. Tell the user, briefly.\n\n${body}`);
    }
    const status = await statusPorcelain(record.leadWorktree);
    if (!status.ok) refuse(status.error);
    const s = status as Extract<typeof status, { ok: true }>;
    if (!s.clean) refuse(`Your worktree has uncommitted changes (${s.entries.slice(0, 20).map((e) => e.path).join(', ')}). Have a Builder commit or discard them, then finish again.`);
    if (this.checking.has(missionId)) refuse('The repository checks are still running; wait for their results, then finish.');
    if (record.preset?.id === 'issue_pr') return this.finishIssuePr(missionId, args);
    const policy = await this.policyFor(record);
    if (policy.kind === 'invalid') refuse(`The repository's check policy cannot be used, so the mission cannot be verified: ${policy.error}. Tell the user; it is fixed on the base branch, not in this mission.`);
    if (policy.kind === 'ok' && !this.deps.evidenceDir) refuse('This repository has a check policy, but this app cannot run checks, so the mission cannot finish here.');
    this.finishing.add(missionId);
    void this.verifyThenPublish(missionId, args, policy).finally(() => this.finishing.delete(missionId));
    const publish = record.pr ? 'push the new commits and update the PR description' : 'push the branch and open the PR';
    return ok(policy.kind === 'ok'
      ? `Finishing: the app runs the repository's required checks on your branch, then will ${publish} only if they pass. End your turn; the app messages you with the outcome.`
      : `Finishing: the app will ${publish}. End your turn; the app messages you when it is done.`);
  }

  /**
   * finish_mission's background half: the policy's required checks (when it has one), then
   * publishing. `opts.sha`: the commit the checks must run on (Issue→PR: the reviewed one); the run
   * is refused when the worktree is anywhere else.
   */
  private async verifyThenPublish(missionId: string, args: MissionToolArgs['finish_mission'], policy: PolicyRead, opts: { sha?: string; draft?: boolean } = {}): Promise<void> {
    let checks: ReportChecks | undefined;
    if (policy.kind === 'ok') {
      const record = this.records.get(missionId);
      if (!record) return;
      await this.setStage(missionId, 'verifying');
      let sha = opts.sha;
      if (!sha) {
        const head = await currentHead(record.leadWorktree);
        if (!head.ok) return void this.tellLead(missionId, `finish_mission did not publish: ${head.error}`);
        sha = (head as Extract<typeof head, { ok: true }>).sha;
      }
      const prior = record.checks;
      // A passing run on this exact commit under this exact policy needs no second run.
      const summary = prior && prior.sha === sha && prior.policyDigest === policy.digest && prior.outcome === 'pass'
        ? prior
        : await this.executeChecks(missionId, policy, sha);
      if (!summary) {
        await this.setStage(missionId, 'working');
        return void this.tellLead(missionId, 'finish_mission did not publish: the repository checks could not run. Tell the user.');
      }
      if (summary.outcome !== 'pass') {
        await this.setStage(missionId, 'working');
        const results = await checksMessage(summary, this.evidenceRunDir(missionId, summary.runId));
        return void this.tellLead(missionId, `finish_mission did not publish. ${results}\n\nFix what failed (send it back to a Builder), then call finish_mission again.`);
      }
      checks = { sha: summary.sha, lines: describeResults(summary) };
    }
    await this.setStage(missionId, 'publishing');
    // A successful publish marks the stage itself, in the same write as the state.
    await publishMission(this.gitActionDeps(), missionId, args, checks, opts.draft === true);
    const stage = this.records.get(missionId)?.stage;
    if (stage === 'publishing') await this.setStage(missionId, 'working');
    else if (stage === 'ci') this.watchCi(missionId);
  }

  // -------------------------------------------------------------------------------------------
  // Issue→PR: watching the draft PR's CI, then marking it ready

  private watchCi(missionId: string, delayMs = this.deps.ciTiming?.pollMs ?? CI_POLL_MS): void {
    this.stopCi(missionId);
    if (this.disposed) return;
    const timer = setTimeout(() => void this.pollCi(missionId).catch((e) => this.deps.log('warn', `mission ${missionId}: CI watch failed: ${errorMessage(e)}`)), delayMs);
    timer.unref?.();
    this.ciTimers.set(missionId, timer);
  }

  private stopCi(missionId: string): void {
    const timer = this.ciTimers.get(missionId);
    if (timer) clearTimeout(timer);
    this.ciTimers.delete(missionId);
  }

  /** One reading of the PR's CI: keep waiting, mark the draft ready, or hand the failure back to the Lead. */
  private async pollCi(missionId: string): Promise<void> {
    this.ciTimers.delete(missionId);
    const record = this.records.get(missionId);
    if (this.disposed || !record || record.stage !== 'ci' || !record.pr || !record.ci || record.ci.timedOut || OVER.has(record.state)) return;
    const port = this.deps.ci ?? githubCi;
    const url = record.pr.url;
    const status = await port.read(record.leadWorktree, url).catch((e: unknown): PrCiStatus => ({ ok: false, error: errorMessage(e) }));
    const current = this.records.get(missionId);
    // The mission moved on (a new finish, a stop) while GitHub answered.
    if (this.disposed || !current || current.stage !== 'ci' || !current.ci || current.ci.sha !== record.ci.sha) return;
    if (!status.ok) {
      const errors = (current.ci.errors ?? 0) + 1;
      await this.mutate(missionId, (d) => {
        if (d.ci) d.ci.errors = errors;
      }).catch(() => undefined);
      if (errors === CI_ERROR_LIMIT) await this.tellLead(missionId, `The app cannot read the CI of ${url} (${status.error}); it keeps trying. Tell the user if this persists.`);
      return this.watchCi(missionId);
    }
    const waited = Date.now() - current.ci.since;
    const verdict = ciVerdict(status, current.ci.sha, waited, this.deps.ciTiming?.noChecksGraceMs ?? CI_NO_CHECKS_GRACE_MS);
    const sha = current.ci.sha.slice(0, 9);
    switch (verdict.kind) {
      case 'closed':
        // Merged or closed: the PR poll ends the mission.
        return;
      case 'pending': {
        if (waited >= (this.deps.ciTiming?.timeoutMs ?? CI_TIMEOUT_MS)) {
          await this.mutate(missionId, (d) => {
            if (d.ci) d.ci.timedOut = true;
          });
          return void this.tellLead(missionId, `CI on ${url} has not finished ${formatWait(waited)} after the push, so the app stopped watching; the PR stays a draft. Tell the user.`);
        }
        if (current.ci.errors) await this.mutate(missionId, (d) => {
          if (d.ci) delete d.ci.errors;
        }).catch(() => undefined);
        return this.watchCi(missionId);
      }
      case 'moved':
        await this.mutate(missionId, (d) => {
          d.stage = 'working';
          delete d.ci;
        });
        return void this.tellLead(missionId, `The PR's branch now has a commit the mission did not push (${verdict.head.slice(0, 9)}), so its CI no longer speaks for this mission's reviewed commit ${sha}. Ask the user how to proceed.`);
      case 'fail':
        await this.mutate(missionId, (d) => {
          d.stage = 'working';
          delete d.ci;
        });
        return void this.tellLead(missionId, [
          `CI failed on ${sha} (${url}):`,
          ...verdict.failed.map((c) => `- ${c.name}: ${c.bucket === 'cancel' ? 'cancelled' : 'failed'}${c.link ? ` (${c.link})` : ''}`),
          '',
          'Send the fix to a Builder, then call finish_mission again: the new commit is reviewed and checked, then pushed to the same PR.'
        ].join('\n'));
      case 'pass': {
        if (status.draft) {
          const ready = await port.markReady(record.leadWorktree, url);
          if (!ready.ok) {
            const errors = (current.ci.errors ?? 0) + 1;
            await this.mutate(missionId, (d) => {
              if (d.ci) d.ci.errors = errors;
            }).catch(() => undefined);
            if (errors === CI_ERROR_LIMIT) await this.tellLead(missionId, `CI passed on ${sha}, but the app cannot mark ${url} ready (${ready.error}); it keeps trying. Tell the user if this persists.`);
            return this.watchCi(missionId);
          }
        }
        await this.mutate(missionId, (d) => {
          d.stage = 'ready';
          delete d.ci;
          if (d.pr) d.pr.draft = false;
        });
        const what = verdict.noChecks ? 'GitHub runs no CI checks on it' : `CI passed on ${sha} (${verdict.gate.map((c) => c.name).join(', ')})`;
        return void this.tellLead(missionId, `${what}, so the PR is marked ready for the user to review and merge: ${url}. Tell the user, briefly.`);
      }
    }
  }

  /** Issue→PR only; Classic missions have no stage. */
  private async setStage(missionId: string, stage: NonNullable<MissionRecord['stage']>): Promise<void> {
    await this.mutate(missionId, (d) => {
      if (d.preset?.id === 'issue_pr') d.stage = stage;
    }).catch((e) => this.deps.log('warn', `mission ${missionId}: could not record stage ${stage}: ${errorMessage(e)}`));
  }

  // -------------------------------------------------------------------------------------------
  // Issue→PR: review, then the checks, then a draft PR

  private async finishIssuePr(missionId: string, args: MissionToolArgs['finish_mission']): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    if (record.preset?.variant === 'investigate') return this.finishInvestigation(missionId, args);
    const policy = await this.policyFor(record);
    if (policy.kind !== 'ok') refuse(policy.kind === 'none'
      ? `This Issue→PR mission needs the repository's check policy (${POLICY_PATH}), which the commit it started from does not have. Tell the user.`
      : `The repository's check policy cannot be used: ${policy.error}. Tell the user; it is fixed on the base branch, not in this mission.`);
    if (!this.deps.evidenceDir) refuse('This app cannot run repository checks, so this mission cannot finish here.');
    if (record.review?.blockedUntilUser) refuse(`The Reviewer asked for changes ${MISSION_LIMITS.reviewRounds} times. Ask the user how to proceed; you can finish again after they reply.`);
    const head = await currentHead(record.leadWorktree);
    if (!head.ok) refuse(head.error);
    const sha = (head as Extract<typeof head, { ok: true }>).sha;
    if (record.review?.status === 'requested' && record.review.sha === sha) refuse('A review of this commit is already under way. End your turn; the app messages you with the verdict.');
    await this.mutate(missionId, (d) => {
      d.pendingReport = args;
    });
    if (record.review?.status === 'approved' && record.review.sha === sha) {
      this.finishing.add(missionId);
      void this.verifyThenPublish(missionId, args, policy, { sha, draft: true }).finally(() => this.finishing.delete(missionId));
      return ok(`The Reviewer already approved ${sha.slice(0, 9)}. The app runs the repository's required checks on it, then opens a draft PR only if they pass. End your turn; the app messages you with the outcome.`);
    }
    await this.requestReview(missionId, sha);
    return ok(`Review requested for ${sha.slice(0, 9)}: an independent Reviewer checks the change against the request. End your turn; the app messages you with its verdict.`);
  }

  /** An investigation ends with its findings; it publishes nothing and must not have changed code. */
  private async finishInvestigation(missionId: string, args: MissionToolArgs['finish_mission']): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    if (record.startSha) {
      const log = await builderLog(record.leadWorktree, { from: record.startSha, to: 'HEAD' });
      if (!log.ok) refuse(log.error);
      const count = (log as Extract<typeof log, { ok: true }>).count;
      if (count > 0) refuse(`An investigation changes no code, but the mission branch has ${count} commit(s) since it started. Have a Builder reset the branch to ${record.startSha.slice(0, 9)}, or ask the user.`);
    }
    const body = renderReport(args, { kind: 'local', reason: 'an investigation ends with its findings; there is no PR' });
    await this.mutate(missionId, (d) => {
      d.state = 'done_local';
      d.stage = 'published';
      d.report = body;
    });
    return ok(`The investigation is finished. Tell the user the findings and your recommendation, briefly.\n\n${body}`);
  }

  /** Asks the Reviewer (started on first use, on the Lead's harness and model, in Plan) to review `sha`. */
  private async requestReview(missionId: string, sha: string): Promise<void> {
    const record = this.records.get(missionId)!;
    let sessionId = record.review?.sessionId;
    if (!sessionId || !this.deps.sessions.get(sessionId)) {
      const lead = this.deps.sessions.get(record.leadId);
      if (!lead) refuse('The Lead session is gone.');
      const l = lead!;
      if (!missionSupport(l.config.harness).reviewer) refuse(`${HARNESS_BY_ID[l.config.harness]?.name ?? l.config.harness} cannot run the Reviewer.`);
      const model = l.activeModel ?? l.config.model;
      const effort = l.activeEffort ?? l.config.effort;
      try {
        const meta = await this.deps.sessions.createMissionSession({
          config: {
            harness: l.config.harness,
            projectRoot: record.projectRoot,
            ...(model ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(l.config.codexModelProvider ? { codexModelProvider: l.config.codexModelProvider } : {}),
            ...(l.config.acpAgent ? { acpAgent: l.config.acpAgent } : {}),
            permissionMode: 'plan',
            useWorktree: false
          },
          title: 'Reviewer',
          cwd: record.leadWorktree,
          mission: { missionId, role: 'reviewer', leadId: record.leadId, builderState: 'working' }
        });
        sessionId = meta.id;
      } catch (e) {
        return refuse(`The Reviewer could not be started: ${errorMessage(e)}`);
      }
    }
    const reviewer = sessionId;
    const previous = record.review?.status === 'changes' ? record.review : undefined;
    const round = (record.review?.changesRounds ?? 0) + 1;
    const text = reviewRequestMessage({ sha, round, brief: record.brief ?? { text: '(The request was not recorded; review against the Lead’s report.)' }, ...(previous ? { previous } : {}) });
    await this.mutate(missionId, (d) => {
      d.review = { changesRounds: d.review?.changesRounds ?? 0, sessionId: reviewer, sha, status: 'requested', requestedAt: Date.now() };
      d.stage = 'reviewing';
      (d.inbox.builders[REVIEWER_TARGET] ??= []).push(makeInboxEntry(previous ? 'note' : 'kickoff', text));
    });
    this.delivery.schedule(missionId, REVIEWER_TARGET);
  }

  private async reviewerTool(missionId: string, call: MissionToolCall): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    const review = record.review;
    switch (call.tool) {
      case 'review_diff': {
        if (!review?.sha || !record.startSha) refuse('There is nothing to review yet.');
        const args = call.args as MissionToolArgs['review_diff'];
        const r = await builderDiff(record.leadWorktree, { from: record.startSha!, to: review!.sha!, stat: args.stat === true });
        if (!r.ok) refuse(r.error);
        return ok(`Changes from where the mission started (${record.startSha!.slice(0, 9)}) to the candidate ${review!.sha!.slice(0, 9)}:\n\n${(r as Extract<typeof r, { ok: true }>).text}`);
      }
      case 'submit_review': return this.serialOp(missionId, () => this.submitReview(missionId, call.args as MissionToolArgs['submit_review']));
      default: return { text: 'Unknown Mission tool for a Reviewer.', isError: true };
    }
  }

  private async submitReview(missionId: string, args: MissionToolArgs['submit_review']): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    const review = record.review;
    if (!review || review.status !== 'requested' || !review.sha) refuse('No review is asked of you right now. End your turn.');
    const blocking = args.findings.filter((f) => f.severity === 'blocking');
    if (args.verdict === 'approve' && blocking.length) refuse(`You listed ${blocking.length} blocking finding(s): approve only when nothing blocks. Submit verdict "changes", or mark them as suggestions if they truly do not block.`);
    if (args.verdict === 'changes' && !blocking.length) refuse('verdict "changes" needs at least one blocking finding. With only suggestions, approve.');
    const sha = review!.sha!;
    const head = await currentHead(record.leadWorktree);
    const moved = !head.ok || (head as Extract<typeof head, { ok: true }>).sha !== sha;
    const after = await this.mutate(missionId, (d) => {
      const r = d.review!;
      r.status = args.verdict === 'approve' ? 'approved' : 'changes';
      r.summary = args.summary;
      r.findings = args.findings;
      r.submittedAt = Date.now();
      delete r.nudged;
      if (r.status === 'changes') {
        r.changesRounds += 1;
        if (r.changesRounds >= MISSION_LIMITS.reviewRounds) {
          r.blockedUntilUser = true;
          if (d.state === 'running') d.state = 'waiting_user';
        }
      }
      d.stage = r.status === 'approved' && !moved ? 'verifying' : 'working';
      return structuredClone(d);
    });
    const r = after.review!;
    if (r.status === 'changes') {
      const lines = [
        `The Reviewer asked for changes on ${sha.slice(0, 9)} (round ${r.changesRounds} of ${MISSION_LIMITS.reviewRounds}):`,
        '',
        args.summary,
        '',
        'Blocking:',
        ...blocking.map((f) => `- ${f.issue}${f.file ? ` (${f.file})` : ''}${f.evidence ? `\n  Evidence: ${clip(f.evidence, 800)}` : ''}`),
        ...(args.findings.length > blocking.length ? ['', 'Suggestions:', ...args.findings.filter((f) => f.severity !== 'blocking').map((f) => `- ${f.issue}${f.file ? ` (${f.file})` : ''}`)] : []),
        '',
        r.blockedUntilUser
          ? `That is the ${MISSION_LIMITS.reviewRounds}th round asking for changes: ask the user how to proceed (one question). finish_mission is refused until they reply.`
          : 'Send the work back to a Builder with exactly what to fix, then call finish_mission again for a new review.'
      ];
      await this.tellLead(missionId, lines.join('\n'));
      return ok('Your review went to the Lead. End your turn; the app asks you again if the work comes back.');
    }
    if (moved) {
      await this.tellLead(missionId, `The Reviewer approved ${sha.slice(0, 9)}, but the branch has moved since; call finish_mission to have the new commit reviewed.`);
      return ok('Your approval was recorded. End your turn.');
    }
    const report = after.pendingReport;
    const policy = await this.policyFor(after);
    if (!report || policy.kind !== 'ok') {
      await this.setStage(missionId, 'working');
      await this.tellLead(missionId, `The Reviewer approved ${sha.slice(0, 9)}. Call finish_mission again to run the checks and open the PR.`);
      return ok('Your approval was recorded. End your turn.');
    }
    await this.tellLead(missionId, `The Reviewer approved ${sha.slice(0, 9)}${args.findings.length ? ` with ${args.findings.length} suggestion(s): ${args.findings.map((f) => f.issue).join('; ')}` : ''}. The app now runs the repository's required checks on it and opens a draft PR if they pass.`);
    this.finishing.add(missionId);
    void this.verifyThenPublish(missionId, report, policy, { sha, draft: true }).finally(() => this.finishing.delete(missionId));
    return ok('Your approval was recorded. End your turn.');
  }

  /** The Reviewer ended a turn with a review still asked of it: one reminder, then the request is dropped. */
  private async onReviewerTurnEnd(missionId: string): Promise<void> {
    const record = this.records.get(missionId);
    if (!record?.review || record.review.status !== 'requested' || inboxOf(record, REVIEWER_TARGET).length) return;
    if (!record.review.nudged) {
      await this.mutate(missionId, (d) => {
        d.review!.nudged = true;
        (d.inbox.builders[REVIEWER_TARGET] ??= []).push(makeInboxEntry('note', 'You ended your turn without a verdict. Call submit_review({ verdict, summary, findings }) now, then end your turn.'));
      }).catch(() => undefined);
      this.delivery.schedule(missionId, REVIEWER_TARGET);
      return;
    }
    await this.abandonReview(missionId, 'ended its turn twice without submit_review');
  }

  private async abandonReview(missionId: string, why: string): Promise<void> {
    const record = this.records.get(missionId);
    if (!record?.review || record.review.status !== 'requested') return;
    await this.mutate(missionId, (d) => {
      d.review!.status = 'abandoned';
      delete d.review!.nudged;
      delete d.inbox.builders[REVIEWER_TARGET];
      d.stage = 'working';
    }).catch(() => undefined);
    await this.tellLead(missionId, `The Reviewer ${why}, so there is no verdict. Call finish_mission to ask for the review again, or tell the user.`);
  }

  private async runChecksTool(missionId: string): Promise<MissionToolResult> {
    const record = this.dispatchable(missionId);
    if (!this.deps.evidenceDir) refuse('This app cannot run repository checks.');
    if (this.checking.has(missionId)) refuse('The repository checks are already running; the app messages you with the results.');
    const policy = await this.policyFor(record);
    if (policy.kind === 'none') refuse(`This repository has no check policy (${POLICY_PATH} on the commit the mission started from), so the app has no checks to run. Verify through your Builders as usual.`);
    if (policy.kind === 'invalid') refuse(`The repository's check policy cannot be used: ${policy.error}. Tell the user; it is fixed on the base branch, not in this mission.`);
    const shared = record.builders.filter((b) => isActive(b) && !b.worktree);
    if (shared.length) refuse(`${shared.map((b) => who(b)).join(', ')} ${shared.length === 1 ? 'still works' : 'still work'} in your worktree, and the checks need it to themselves. Wait for ${shared.length === 1 ? 'it' : 'them'} to report first.`);
    const status = await statusPorcelain(record.leadWorktree);
    if (!status.ok) refuse(status.error);
    const st = status as Extract<typeof status, { ok: true }>;
    if (!st.clean) refuse(`Your worktree has uncommitted changes (${st.entries.slice(0, 20).map((e) => e.path).join(', ')}). The checks run on a commit: have a Builder commit or discard them first.`);
    const head = await currentHead(record.leadWorktree);
    if (!head.ok) refuse(head.error);
    const sha = (head as Extract<typeof head, { ok: true }>).sha;
    const ready = policy as Extract<PolicyRead, { kind: 'ok' }>;
    void this.executeChecks(missionId, ready, sha).then(async (summary) =>
      this.tellLead(missionId, summary ? await checksMessage(summary, this.evidenceRunDir(missionId, summary.runId)) : 'The repository checks could not run. Tell the user.')
    );
    return ok(`Running ${ready.policy.checks.length} check(s) from the repository's policy on ${sha.slice(0, 9)}. End your turn: the app messages you with the results.`);
  }

  /** The policy as committed where the mission started: the work under check cannot change it. */
  private async policyFor(record: MissionRecord): Promise<PolicyRead> {
    if (!record.git || !record.startSha) return { kind: 'none' };
    return readCheckPolicy(record.leadWorktree, record.startSha);
  }

  private evidenceRunDir(missionId: string, runId: string): string {
    return path.join(this.deps.evidenceDir ?? '', missionId, runId);
  }

  /** Runs the checks on `sha` and saves the summary on the record. Undefined when the run itself broke. */
  private async executeChecks(missionId: string, policy: Extract<PolicyRead, { kind: 'ok' }>, sha: string): Promise<CheckRunSummary | undefined> {
    const record = this.records.get(missionId);
    if (!record || !this.deps.evidenceDir) return undefined;
    const controller = new AbortController();
    this.checking.set(missionId, controller);
    try {
      const runId = shortId('cr_');
      const { summary } = await runPolicyChecks({
        runId,
        cwd: record.leadWorktree,
        sha,
        policy: policy.policy,
        policyDigest: policy.digest,
        dir: this.evidenceRunDir(missionId, runId),
        task: `mission:${missionId}`,
        log: this.deps.log,
        signal: controller.signal
      });
      await this.mutate(missionId, (d) => {
        d.checks = summary;
      });
      return summary;
    } catch (e) {
      this.deps.log('warn', `mission ${missionId}: the repository checks failed to run: ${errorMessage(e)}`);
      return undefined;
    } finally {
      if (this.checking.get(missionId) === controller) this.checking.delete(missionId);
    }
  }

  private async tellLead(missionId: string, text: string): Promise<void> {
    if (!this.records.has(missionId)) return;
    await this.delivery.enqueue(missionId, 'lead', { kind: 'note', text }).catch((e) => this.deps.log('warn', `mission ${missionId}: could not queue a message for the Lead: ${errorMessage(e)}`));
  }

  /** Stops the mission's background verification: a check run in progress and the CI watch. */
  private abortChecks(missionId: string): void {
    this.checking.get(missionId)?.abort();
    this.stopCi(missionId);
  }

  /** The Reviewer's session id, as a list to stop alongside the Builders. */
  private reviewerSession(record: MissionRecord): string[] {
    return record.review?.sessionId ? [record.review.sessionId] : [];
  }

  private async askLead(missionId: string, builderId: string, question: string): Promise<MissionToolResult> {
    await this.mutate(missionId, (d) => {
      const b = findBuilder(d, builderId);
      b.state = 'waiting_lead';
      b.pendingQuestion = question;
      d.inbox.lead.push(makeInboxEntry('question', `${who(b)} "${b.title}" asks:\n\n${question}\n\nAnswer with message_builder({ builderId: "${b.id}", text }).`, { builderId: b.id }));
    });
    this.delivery.schedule(missionId, 'lead');
    return ok('Your question went to the Lead. End your turn now; the answer arrives as a message.');
  }

  private async reportDone(missionId: string, builderId: string, args: MissionToolArgs['report_done']): Promise<MissionToolResult> {
    const record = this.records.get(missionId)!;
    const builder = findBuilder(record, builderId);
    let uncommitted: string[] | undefined;
    if (record.git && builder.worktree) {
      const landed = await isLanded(builder.worktree.path, record.leadBranch ?? 'HEAD', builder.worktree.branch);
      if (!landed.ok) refuse(landed.error);
      if (!(landed as Extract<typeof landed, { ok: true }>).landed) refuse('Your work is not on the Lead branch yet: merge it, test, commit, call land_on_lead, then report_done.');
    } else if (record.git) {
      const status = await statusPorcelain(record.leadWorktree);
      if (status.ok && !status.clean) {
        const othersWorking = record.builders.some((b) => b.id !== builder.id && !b.worktree && isActive(b));
        const paths = status.entries.map((e) => e.path);
        if (!othersWorking) refuse(`The worktree has uncommitted changes (${paths.slice(0, 20).join(', ')}). Commit your own files (git add <paths>; git commit), then call report_done again.`);
        uncommitted = paths.slice(0, 50);
      }
    }
    await this.mutate(missionId, (d) => {
      const b = findBuilder(d, builderId);
      b.state = 'done';
      delete b.pendingQuestion;
      b.lastReport = { summary: args.summary, verification: args.verification, ...(args.files ? { files: args.files } : {}), ...(uncommitted ? { uncommitted } : {}), at: Date.now() };
      const lines = [
        `${who(b)} "${b.title}" reports done:`,
        '',
        args.summary,
        '',
        'Verification:',
        ...(args.verification.length ? args.verification.map((v) => `- ${v}`) : ['- (none given)']),
        ...(args.files?.length ? ['', `Files: ${args.files.join(', ')}`] : []),
        ...(uncommitted ? ['', `Uncommitted in the shared worktree when it reported (another Builder is still working there): ${uncommitted.join(', ')}`] : []),
        '',
        `Check it with builder_diff and builder_log, record_check the result, then accept_builder({ builderId: "${b.id}" }) or send it back with message_builder.`
      ];
      d.inbox.lead.push(makeInboxEntry('report', lines.join('\n'), { builderId: b.id }));
    });
    this.delivery.schedule(missionId, 'lead');
    return ok('Reported to the Lead. End your turn; the Lead may send follow-up work.');
  }

  private async reportBlocked(missionId: string, builderId: string, reason: string): Promise<MissionToolResult> {
    await this.mutate(missionId, (d) => {
      const b = findBuilder(d, builderId);
      b.state = 'failed';
      delete b.pendingQuestion;
      d.inbox.lead.push(makeInboxEntry('failed', `${who(b)} "${b.title}" is blocked:\n\n${reason}\n\nAnswer with message_builder, or stop_builder it.`, { builderId: b.id }));
    });
    this.delivery.schedule(missionId, 'lead');
    return ok('The Lead was told. End your turn.');
  }

  // -------------------------------------------------------------------------------------------
  // Events

  private onEvent(env: SessionEventEnvelope): void {
    if (this.disposed) return;
    const ref = this.bySession.get(env.sessionId);
    if (!ref) return;
    const record = this.records.get(ref.missionId);
    if (!record) return;
    const ev = env.event;
    if (ev.type === 'item.upsert') {
      const item = ev.item;
      if (item.kind === 'assistant' && !item.streaming && item.text) this.lastAssistant.set(env.sessionId, item.text);
      else if (item.kind === 'user' && !item.origin && ref.role === 'lead') void this.onLeadUserMessage(ref.missionId);
      else if (item.kind === 'turn') {
        if (ref.role === 'builder') void this.onBuilderTurnEnd(ref.missionId, ref.builderId!, item);
        // After the kick, so a reminder already queued for it is seen.
        if (ref.role === 'reviewer') void this.onReviewerTurnEnd(ref.missionId);
        this.kick(ref);
      }
    } else if (ev.type === 'status') {
      if (ev.status === 'idle' || ev.status === 'stopped' || ev.status === 'error') this.kick(ref);
    } else if (ev.type === 'approval.resolved') {
      this.onApprovalResolved(env.sessionId, ev.requestId, ev.decision);
      this.kick(ref);
    } else if (ev.type === 'error' && ev.fatal && ref.role === 'builder') {
      void this.onBuilderFailed(ref.missionId, ref.builderId!, ev.message);
    } else if (ev.type === 'error' && ev.fatal && ref.role === 'reviewer') {
      void this.abandonReview(ref.missionId, `stopped with an error: ${clip(ev.message, 400)}`);
    }
  }

  /** The user wrote to the Lead: failed-check and review blocks lift and finished or waiting work resumes. */
  private async onLeadUserMessage(missionId: string): Promise<void> {
    await this.mutate(missionId, (d) => {
      if (d.checksBlockedUntilUser?.length) d.checksBlockedUntilUser = [];
      if (d.review?.blockedUntilUser) {
        delete d.review.blockedUntilUser;
        d.review.changesRounds = 0;
      }
      if ((d.stage === 'published' || d.stage === 'ready') && (d.state === 'pr_open' || d.state === 'done_local')) d.stage = 'working';
      if (d.state === 'waiting_user' || d.state === 'pr_open' || d.state === 'done_local' || d.state === 'interrupted') d.state = 'running';
    }).catch((e) => this.deps.log('warn', `mission ${missionId}: could not record the user's message: ${errorMessage(e)}`));
  }

  private async onBuilderTurnEnd(missionId: string, builderId: string, turn: Extract<TranscriptItem, { kind: 'turn' }>): Promise<void> {
    const sessionId = this.records.get(missionId)?.builders.find((b) => b.id === builderId)?.sessionId;
    const said = sessionId ? this.lastAssistant.get(sessionId) : undefined;
    const queued = await this.mutate(missionId, (d) => {
      const b = d.builders.find((x) => x.id === builderId);
      if (!b || b.state !== 'working' || b.accepted || !DELIVERING.has(d.state)) return false;
      if (turn.status === 'failed') {
        b.state = 'failed';
        d.inbox.lead.push(makeInboxEntry('failed', `${who(b)} "${b.title}": its turn failed${turn.error ? `: ${clip(turn.error, 600)}` : '.'}\n\nSend it a message to retry, or stop_builder it.`, { builderId: b.id }));
        return true;
      }
      // A message already waiting for it starts its next turn; nothing to report yet.
      if (d.inbox.builders[b.id]?.length) return false;
      b.state = 'waiting_lead';
      d.inbox.lead.push(makeInboxEntry('note', `${who(b)} "${b.title}" ended its turn${turn.status === 'interrupted' ? ' (interrupted)' : ''} without report_done, ask_lead or report_blocked.${said ? ` Its last words:\n\n${clip(said, 1_500)}` : ''}\n\nTell it what to do with message_builder.`, { builderId: b.id }));
      return true;
    }).catch((e) => {
      this.deps.log('warn', `mission ${missionId}: could not record ${builderId}'s turn end: ${errorMessage(e)}`);
      return false;
    });
    if (queued) this.delivery.schedule(missionId, 'lead');
  }

  private async onBuilderFailed(missionId: string, builderId: string, message: string): Promise<void> {
    const queued = await this.mutate(missionId, (d) => {
      const b = d.builders.find((x) => x.id === builderId);
      if (!b || b.accepted || b.state === 'stopped' || b.state === 'failed' || !DELIVERING.has(d.state)) return false;
      b.state = 'failed';
      d.inbox.lead.push(makeInboxEntry('failed', `${who(b)} "${b.title}" stopped with an error: ${clip(message, 600)}\n\nSend it a message to retry, or stop_builder it.`, { builderId: b.id }));
      return true;
    }).catch(() => false);
    if (queued) this.delivery.schedule(missionId, 'lead');
  }

  private onApprovalResolved(sessionId: string, requestId: string, decision: ApprovalDecision): void {
    const pending = this.approvals.get(requestId);
    if (!pending) {
      if (this.bySession.get(sessionId)?.role === 'builder') {
        this.resolvedEarly.add(requestId);
        if (this.resolvedEarly.size > 200) this.resolvedEarly.delete(this.resolvedEarly.values().next().value!);
      }
      return;
    }
    if (pending.sessionId !== sessionId) return;
    this.approvals.delete(requestId);
    const record = this.records.get(pending.missionId);
    if (!record) return;
    if (pending.mirrored) {
      this.deps.sessions.emitHostItem(record.leadId, { id: requestId, kind: 'approval', ts: pending.request.createdAt, request: pending.request, decision, decidedAt: Date.now(), decidedBy: pending.resolvingBy ?? 'user' });
    }
    void this.mutate(pending.missionId, (d) => {
      // Undelivered news of an answered request is stale.
      d.inbox.lead = d.inbox.lead.filter((e) => e.requestId !== requestId);
      if (d.state === 'waiting_user' && !this.waitingOnUser(d)) d.state = 'running';
    }).catch((e) => this.deps.log('warn', `mission ${pending.missionId}: could not record the answer to ${requestId}: ${errorMessage(e)}`));
  }

  private waitingOnUser(d: MissionRecord): boolean {
    if (d.checksBlockedUntilUser?.length) return true;
    for (const p of this.approvals.values()) if (p.missionId === d.id && p.mirrored) return true;
    return false;
  }

  private kick(ref: SessionRef): void {
    const record = this.records.get(ref.missionId);
    if (!record) return;
    const target: DeliveryTarget = ref.role === 'lead' ? 'lead' : ref.role === 'reviewer' ? REVIEWER_TARGET : ref.builderId!;
    if (inboxOf(record, target).length) this.delivery.schedule(ref.missionId, target);
  }

  /** The user's own message, as typed, is the Lead's first turn. */
  private sendFirst(leadId: string, input: UserInput): void {
    void this.deps.sessions.send(leadId, input).catch((e) => this.deps.sessions.note(leadId, `The mission's first message could not be sent: ${errorMessage(e)}`, 'error'));
  }

  // -------------------------------------------------------------------------------------------
  // Ending

  private async mergeShaOf(record: MissionRecord): Promise<string | undefined> {
    if (!record.pr) return undefined;
    const status = await (this.deps.ci ?? githubCi).read(record.leadWorktree, record.pr.url).catch(() => undefined);
    return status?.ok ? status.mergeSha : undefined;
  }

  private async end(missionId: string, how: 'merged' | 'closed'): Promise<void> {
    const record = this.records.get(missionId);
    if (!record || record.state === 'ended') return;
    // What actually landed, as GitHub reports it; best effort, the ending does not wait on it twice.
    const mergeSha = how === 'merged' && record.pr ? await this.mergeShaOf(record) : undefined;
    const now = Date.now();
    const after = await this.mutate(missionId, (d) => {
      d.state = 'ended';
      d.prOutcome = how;
      if (mergeSha && d.pr) d.pr.mergeSha = mergeSha;
      for (const b of d.builders) if (isActive(b)) Object.assign(b, { state: 'stopped' as const, endedAt: now });
      d.inbox = { lead: [], builders: {} };
      d.checksBlockedUntilUser = [];
      return structuredClone(d);
    });
    this.dropMissionApprovals(missionId);
    this.revokeAll(after);
    this.abortChecks(missionId);
    await Promise.allSettled([...after.builders.filter((b) => !b.cleaned).map((b) => b.sessionId), ...this.reviewerSession(after)].map((id) => this.deps.sessions.stop(id)));
    const notes: string[] = [];
    await cleanMissionBuilders(this.gitActionDeps(), missionId, (b) => !!b.worktree && !b.cleaned, notes);
    if (after.leadWorktreeOwned && !after.leadWorktreeCleaned) {
      await this.deps.sessions.stop(after.leadId).catch(() => undefined);
      const current = this.records.get(missionId) ?? after;
      const outcome = await cleanLeadWorktree(current, how === 'merged').catch((e: unknown) => ({ removed: false, note: errorMessage(e) }));
      if (outcome.removed) await this.mutate(missionId, (d) => { d.leadWorktreeCleaned = true; }).catch(() => undefined);
      if (outcome.note) notes.push(outcome.note);
    }
    this.deps.sessions.note(after.leadId, `The PR was ${how}, so the mission ended.${notes.length ? ` ${notes.join(' ')}` : ' Its worktrees were cleaned up.'}`);
  }

  private revokeAll(record: MissionRecord): void {
    const gateway = this.deps.gateway?.();
    if (!gateway) return;
    gateway.revoke(record.leadId);
    for (const b of record.builders) gateway.revoke(b.sessionId);
    if (record.review?.sessionId) gateway.revoke(record.review.sessionId);
  }

  private dropMissionApprovals(missionId: string): void {
    for (const [id, p] of this.approvals) if (p.missionId === missionId) this.approvals.delete(id);
  }

  private forget(missionId: string): void {
    this.records.delete(missionId);
    for (const [id, ref] of this.bySession) if (ref.missionId === missionId) this.bySession.delete(id);
    this.delivery.forgetMission(missionId);
  }

  // -------------------------------------------------------------------------------------------
  // Record I/O

  private recordFile(leadId: string): string {
    return path.join(this.deps.sessionDir(leadId), RECORD_FILE);
  }

  private async writeRecord(record: MissionRecord): Promise<void> {
    try {
      await writeJson(this.recordFile(record.leadId), record);
    } catch (e) {
      throw new RecordWriteError(errorMessage(e));
    }
  }

  /**
   * The one way state changes: `fn` edits a copy, the copy is written, and only then does it
   * replace the live record and update the Lead and Builder rows. Per mission, in order.
   */
  private mutate<T>(missionId: string, fn: (draft: MissionRecord) => T): Promise<T> {
    const run = async (): Promise<T> => {
      const current = this.records.get(missionId);
      if (!current) throw new Refusal('This mission no longer exists.');
      const draft = structuredClone(current);
      const result = fn(draft);
      if (JSON.stringify(draft) !== JSON.stringify(current)) {
        draft.updatedAt = Date.now();
        await this.writeRecord(draft);
        // The mission may have been forgotten (its Lead deleted) while the write ran.
        if (this.records.get(missionId) !== current) return result;
        this.records.set(missionId, draft);
        this.sync(current, draft);
      }
      return result;
    };
    const previous = this.locks.get(missionId) ?? Promise.resolve();
    const next = previous.then(run, run);
    const tail = next.then(() => undefined, () => undefined);
    this.locks.set(missionId, tail);
    void tail.then(() => { if (this.locks.get(missionId) === tail) this.locks.delete(missionId); });
    return next;
  }

  /** Builder lifecycle calls (start, message, accept, stop, finish) of one mission, one at a time. */
  private serialOp<T>(missionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.opLocks.get(missionId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    this.opLocks.set(missionId, tail);
    void tail.then(() => { if (this.opLocks.get(missionId) === tail) this.opLocks.delete(missionId); });
    return next;
  }

  /** The rows the UI reads (`SessionMeta.mission`) follow the record. */
  private sync(before: MissionRecord | undefined, after: MissionRecord): void {
    const { sessions } = this.deps;
    if (!before || before.state !== after.state || before.pr?.url !== after.pr?.url) {
      sessions.setMission(after.leadId, { state: after.state, ...(after.pr?.url ? { prUrl: after.pr.url } : {}) });
    }
    for (const b of after.builders) {
      const prev = before?.builders.find((x) => x.id === b.id);
      if (!prev || prev.state !== b.state) sessions.setMission(b.sessionId, { builderState: b.state });
    }
    // The Reviewer's row shows working while a review is asked of it.
    const reviewer = after.review?.sessionId;
    if (reviewer && (!before || before.review?.status !== after.review?.status || before.review?.sessionId !== reviewer) && sessions.get(reviewer)) {
      const status = after.review!.status;
      sessions.setMission(reviewer, { builderState: status === 'requested' ? 'working' : status === 'abandoned' ? 'failed' : 'done' });
    }
    this.index(after);
    const legacyOutcome = after.state === 'ended' && !after.prOutcome ? (this.deps.sessions.get(after.leadId)?.status === 'merged' ? 'merged' : 'closed') : undefined;
    this.reportAssignment(after.id, (port) => port.missionChanged(after, { title: this.leadTitle(after), ...(legacyOutcome ? { prOutcome: legacyOutcome } : {}) }));
  }

  private leadTitle(record: MissionRecord): string {
    return this.deps.sessions.get(record.leadId)?.title?.trim() || 'Mission';
  }

  /** The Assignment side never fails or delays a mission change; its next report repairs it. */
  private reportAssignment(missionId: string, fn: (port: MissionAssignmentPort) => void): void {
    const port = this.deps.assignments;
    if (!port) return;
    try {
      fn(port);
    } catch (e) {
      this.deps.log('warn', `mission ${missionId}: could not report to its Assignment: ${errorMessage(e)}`);
    }
  }

  private index(record: MissionRecord): void {
    this.bySession.set(record.leadId, { missionId: record.id, role: 'lead' });
    for (const b of record.builders) this.bySession.set(b.sessionId, { missionId: record.id, role: 'builder', builderId: b.id });
    if (record.review?.sessionId) this.bySession.set(record.review.sessionId, { missionId: record.id, role: 'reviewer' });
  }

  // -------------------------------------------------------------------------------------------
  // Lookups

  private refOf(sessionId: string): SessionRef | undefined {
    const ref = this.bySession.get(sessionId);
    if (ref && this.records.has(ref.missionId)) return ref;
    const m = this.deps.sessions.get(sessionId)?.mission;
    const record = m ? this.records.get(m.missionId) : undefined;
    if (!m || !record) return undefined;
    if (m.role === 'lead') return record.leadId === sessionId ? { missionId: record.id, role: 'lead' } : undefined;
    if (m.role === 'reviewer') return record.review?.sessionId === sessionId ? { missionId: record.id, role: 'reviewer' } : undefined;
    const b = record.builders.find((x) => x.sessionId === sessionId);
    return b ? { missionId: record.id, role: 'builder', builderId: b.id } : undefined;
  }

  private leadRecord(leadId: string): MissionRecord {
    const ref = this.refOf(leadId);
    const record = ref?.role === 'lead' ? this.records.get(ref.missionId) : undefined;
    if (!record) throw new Error('This session does not lead a mission.');
    return record;
  }

  private dispatchable(missionId: string): MissionRecord {
    const record = this.records.get(missionId)!;
    if (!DISPATCHING.has(record.state)) refuse(record.state === 'interrupted' ? 'The mission is interrupted; the user resumes it.' : 'The mission is over.');
    if (this.finishing.has(missionId)) refuse('The mission is finishing (push and PR); wait for the app’s message.');
    return record;
  }
}
