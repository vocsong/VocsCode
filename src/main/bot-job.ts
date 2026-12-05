/**
 * Bot job service: manages job preflight, creation, and lifecycle.
 *
 * S2 implementation: guarded jobs with preflight validation, trusted creation receipts,
 * per-job workspaces, and lifecycle management.
 */
import { createHash, randomBytes } from 'node:crypto';
import type {
  BotId,
  BotJob,
  BotJobId,
  BotJobState,
  JobProposal,
  RepoGrant
} from '../shared/bot-types';
import type { HarnessId, ModelRef, PermissionMode } from '../shared/harness-types';
import type { Logger } from './log';
import type { BotStore } from './bot-store';
import type { BotSelectorService } from './bot-selector';

function generateJobId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = 'job-';
  for (let i = 0; i < 12; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

function generateGrantId(): string {
  return `grant-${randomBytes(6).toString('hex')}`;
}

/**
 * Preflight check result for a single requirement.
 */
export interface PreflightCheck {
  name: string;
  status: 'pass' | 'fail' | 'warn' | 'skip';
  message?: string;
  detail?: string;
}

/**
 * Complete preflight result before job creation.
 */
export interface PreflightResult {
  passed: boolean;
  blocked: boolean;
  blockReason?: string;
  checks: PreflightCheck[];
  warnings: string[];
  resolvedConfig: {
    harness: HarnessId;
    model?: ModelRef;
    permissionMode: PermissionMode;
    projectRoot: string;
    grants: Array<{ projectId: string; access: 'read' | 'write' }>;
  };
}

/**
 * Job creation receipt: a unique identifier for idempotent job creation.
 * Same key with same payload = same job. Same key with different payload = rejected.
 */
export interface JobCreationReceipt {
  receiptId: string;
  ownerId: string;
  botId: BotId;
  sourceActionId: string;
  requestDigest: string;
  createdAt: number;
  jobId?: BotJobId;
}

/**
 * Runner capability for preflight checks.
 */
export interface RunnerQualification {
  hostId: string;
  harness: HarnessId;
  os: 'linux' | 'windows' | 'darwin';
  qualified: boolean;
  qualificationProbe?: string;
  qualificationTime?: number;
  reason?: string;
}

export interface BotJobServiceDeps {
  store: BotStore;
  selector: BotSelectorService;
  log: Logger;
  getRunnerQualification?: (harness: HarnessId) => RunnerQualification | undefined;
  getCurrentUserId?: () => string;
}

/**
 * Service for managing bot job lifecycle from preflight through completion.
 *
 * Key invariants:
 * - Jobs cannot start without passing preflight
 * - Creation receipts prevent duplicate jobs
 * - Jobs are persisted before any work begins
 * - State transitions follow the documented flow
 */
export class BotJobService {
  private readonly store: BotStore;
  private readonly selector: BotSelectorService;
  private readonly log: Logger;
  private readonly getRunnerQualification?: (harness: HarnessId) => RunnerQualification | undefined;
  private readonly getCurrentUserId: () => string;
  private receipts: Map<string, JobCreationReceipt> = new Map();

  constructor(deps: BotJobServiceDeps) {
    this.store = deps.store;
    this.selector = deps.selector;
    this.log = deps.log;
    this.getRunnerQualification = deps.getRunnerQualification;
    this.getCurrentUserId = deps.getCurrentUserId ?? (() => 'local-user');
  }

  /**
   * Runs preflight checks for a confirmed proposal.
   * Returns a detailed result with all checks and the resolved configuration.
   */
  async preflight(proposalId: string): Promise<PreflightResult> {
    const proposal = this.selector.getProposal(proposalId);
    if (!proposal) {
      return {
        passed: false,
        blocked: true,
        blockReason: 'Proposal not found',
        checks: [{ name: 'proposal', status: 'fail', message: 'Proposal not found' }],
        warnings: [],
        resolvedConfig: {
          harness: 'claude',
          permissionMode: 'plan',
          projectRoot: '',
          grants: []
        }
      };
    }

    if (proposal.status !== 'confirmed') {
      return {
        passed: false,
        blocked: true,
        blockReason: `Proposal is ${proposal.status}, not confirmed`,
        checks: [{ name: 'proposal', status: 'fail', message: `Proposal must be confirmed (current: ${proposal.status})` }],
        warnings: [],
        resolvedConfig: {
          harness: 'claude',
          permissionMode: 'plan',
          projectRoot: '',
          grants: []
        }
      };
    }

    const bot = this.store.get(proposal.botId);
    if (!bot) {
      return {
        passed: false,
        blocked: true,
        blockReason: 'Bot no longer exists',
        checks: [{ name: 'bot', status: 'fail', message: 'Bot not found' }],
        warnings: [],
        resolvedConfig: {
          harness: 'claude',
          permissionMode: 'plan',
          projectRoot: '',
          grants: []
        }
      };
    }

    const checks: PreflightCheck[] = [];
    const warnings: string[] = [];

    checks.push({
      name: 'bot',
      status: bot.archived ? 'fail' : 'pass',
      message: bot.archived ? 'Bot has been archived' : `Bot ${bot.name} is active`
    });

    const harness = proposal.harness ?? bot.defaultHarness;
    const model = proposal.model ?? bot.defaultModel;

    if (this.getRunnerQualification) {
      const qualification = this.getRunnerQualification(harness);
      if (!qualification) {
        checks.push({
          name: 'runner',
          status: 'fail',
          message: `No runner qualification for ${harness}`
        });
      } else if (!qualification.qualified) {
        checks.push({
          name: 'runner',
          status: 'fail',
          message: `Runner not qualified for ${harness}`,
          detail: qualification.reason
        });
      } else {
        checks.push({
          name: 'runner',
          status: 'pass',
          message: `Runner qualified for ${harness} on ${qualification.os}`,
          detail: qualification.qualificationProbe
        });
      }
    } else {
      checks.push({
        name: 'runner',
        status: 'warn',
        message: 'Runner qualification not available'
      });
      warnings.push('Runner qualification check skipped - no qualification provider');
    }

    checks.push({
      name: 'project',
      status: proposal.projectId ? 'pass' : 'fail',
      message: proposal.projectId ? `Project: ${proposal.projectId}` : 'No project specified'
    });

    if (proposal.requestedGrants.length === 0) {
      checks.push({
        name: 'grants',
        status: 'fail',
        message: 'No repository grants specified'
      });
    } else {
      checks.push({
        name: 'grants',
        status: 'pass',
        message: `${proposal.requestedGrants.length} grant(s) requested`,
        detail: proposal.requestedGrants.map((g) => `${g.projectId} (${g.access})`).join(', ')
      });
    }

    checks.push({
      name: 'harness',
      status: 'pass',
      message: `Harness: ${harness}`
    });

    if (bot.version !== proposal.botVersion) {
      warnings.push(`Bot profile updated since proposal (v${proposal.botVersion} → v${bot.version})`);
    }

    const failed = checks.filter((c) => c.status === 'fail');
    const passed = failed.length === 0;

    return {
      passed,
      blocked: !passed,
      blockReason: passed ? undefined : failed.map((c) => c.message).join('; '),
      checks,
      warnings,
      resolvedConfig: {
        harness,
        model,
        permissionMode: 'auto',
        projectRoot: proposal.projectId,
        grants: proposal.requestedGrants.map((g) => ({ projectId: g.projectId, access: g.access }))
      }
    };
  }

  /**
   * Computes a receipt key for idempotent job creation.
   */
  private computeReceiptKey(ownerId: string, botId: BotId, sourceActionId: string): string {
    return createHash('sha256')
      .update(`${ownerId}:${botId}:${sourceActionId}`)
      .digest('hex')
      .slice(0, 32);
  }

  /**
   * Computes a digest of the job request for change detection.
   */
  private computeRequestDigest(proposal: JobProposal): string {
    const data = JSON.stringify({
      brief: proposal.brief,
      projectId: proposal.projectId,
      grants: proposal.requestedGrants,
      harness: proposal.harness,
      model: proposal.model
    });
    return createHash('sha256').update(data).digest('hex').slice(0, 16);
  }

  /**
   * Creates a job from a confirmed proposal after preflight passes.
   * Uses receipts to prevent duplicate jobs.
   *
   * Returns the created job, or throws if:
   * - Preflight fails
   * - Same receipt key exists with different request
   */
  async createJob(proposalId: string, sourceActionId: string): Promise<BotJob> {
    const preflightResult = await this.preflight(proposalId);
    if (!preflightResult.passed) {
      throw new Error(`Preflight failed: ${preflightResult.blockReason}`);
    }

    const proposal = this.selector.getProposal(proposalId);
    if (!proposal) {
      throw new Error('Proposal not found');
    }

    const bot = this.store.get(proposal.botId);
    if (!bot) {
      throw new Error('Bot not found');
    }

    const ownerId = this.getCurrentUserId();
    const receiptKey = this.computeReceiptKey(ownerId, proposal.botId, sourceActionId);
    const requestDigest = this.computeRequestDigest(proposal);

    const existingReceipt = this.receipts.get(receiptKey);
    if (existingReceipt) {
      if (existingReceipt.requestDigest !== requestDigest) {
        throw new Error('Job creation receipt exists with different request - cannot create duplicate with different payload');
      }
      if (existingReceipt.jobId) {
        const existingJobs = await this.store.loadJobs(proposal.botId);
        const existingJob = existingJobs.find((j) => j.id === existingReceipt.jobId);
        if (existingJob) {
          this.log('info', `returning existing job ${existingJob.id} from receipt ${receiptKey}`);
          return existingJob;
        }
      }
    }

    const receipt: JobCreationReceipt = {
      receiptId: `rcpt-${randomBytes(8).toString('hex')}`,
      ownerId,
      botId: proposal.botId,
      sourceActionId,
      requestDigest,
      createdAt: Date.now()
    };

    const now = Date.now();
    const jobId = generateJobId();

    const grants: RepoGrant[] = proposal.requestedGrants.map((g) => ({
      id: generateGrantId(),
      jobId,
      projectId: g.projectId,
      workspaceRef: '',
      access: g.access,
      issuer: ownerId,
      grantedAt: now,
      version: 1
    }));

    const job: BotJob = {
      id: jobId,
      botId: proposal.botId,
      botVersion: bot.version,
      sourceOperationId: sourceActionId,
      brief: proposal.brief,
      projectId: proposal.projectId,
      harness: preflightResult.resolvedConfig.harness,
      model: preflightResult.resolvedConfig.model,
      permissionMode: preflightResult.resolvedConfig.permissionMode,
      sessionRef: '',
      workspaceRef: '',
      grants,
      state: 'preflight',
      attempts: 0,
      createdAt: now,
      updatedAt: now
    };

    const jobs = await this.store.loadJobs(proposal.botId);
    jobs.push(job);
    await this.store.saveJobs(proposal.botId, jobs);

    receipt.jobId = jobId;
    this.receipts.set(receiptKey, receipt);

    proposal.jobId = jobId;

    this.log('info', `created job ${jobId} for bot ${bot.name} with receipt ${receipt.receiptId}`);

    return job;
  }

  /**
   * Updates a job's state with validation.
   */
  async updateJobState(botId: BotId, jobId: BotJobId, newState: BotJobState, detail?: string): Promise<BotJob> {
    const jobs = await this.store.loadJobs(botId);
    const job = jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    const validTransitions = this.getValidTransitions(job.state);
    if (!validTransitions.includes(newState)) {
      throw new Error(`Invalid state transition: ${job.state} → ${newState}`);
    }

    job.state = newState;
    job.stateDetail = detail;
    job.updatedAt = Date.now();

    if (newState === 'completed' || newState === 'blocked' || newState === 'failed' || newState === 'cancelled' || newState === 'interrupted') {
      job.completedAt = Date.now();
      job.outcome = newState === 'completed' ? 'success' : newState;
    }

    if (newState === 'starting') {
      job.attempts++;
    }

    await this.store.saveJobs(botId, jobs);
    this.log('info', `job ${jobId} state: ${job.state}${detail ? ` (${detail})` : ''}`);

    return job;
  }

  /**
   * Gets valid state transitions from a given state.
   */
  private getValidTransitions(state: BotJobState): BotJobState[] {
    const transitions: Record<BotJobState, BotJobState[]> = {
      draft: ['preflight', 'cancelled'],
      preflight: ['queued', 'blocked', 'cancelled'],
      queued: ['starting', 'cancelled'],
      starting: ['running', 'failed', 'cancelled'],
      running: ['awaiting', 'completed', 'blocked', 'failed', 'cancelled', 'interrupted'],
      awaiting: ['running', 'completed', 'blocked', 'failed', 'cancelled', 'interrupted'],
      completed: [],
      blocked: ['preflight'],
      failed: ['preflight'],
      cancelled: [],
      interrupted: ['preflight']
    };
    return transitions[state] ?? [];
  }

  /**
   * Binds a session to a job.
   */
  async bindSession(botId: BotId, jobId: BotJobId, sessionRef: string): Promise<BotJob> {
    const jobs = await this.store.loadJobs(botId);
    const job = jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    job.sessionRef = sessionRef;
    job.updatedAt = Date.now();

    await this.store.saveJobs(botId, jobs);
    this.log('info', `bound session ${sessionRef} to job ${jobId}`);

    return job;
  }

  /**
   * Binds a workspace to a job.
   */
  async bindWorkspace(botId: BotId, jobId: BotJobId, workspaceRef: string): Promise<BotJob> {
    const jobs = await this.store.loadJobs(botId);
    const job = jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    job.workspaceRef = workspaceRef;
    job.updatedAt = Date.now();

    for (const grant of job.grants) {
      grant.workspaceRef = workspaceRef;
    }

    await this.store.saveJobs(botId, jobs);
    this.log('info', `bound workspace ${workspaceRef} to job ${jobId}`);

    return job;
  }

  /**
   * Lists jobs for a bot with optional state filter.
   */
  async listJobs(botId: BotId, states?: BotJobState[]): Promise<BotJob[]> {
    const jobs = await this.store.loadJobs(botId);
    if (!states || states.length === 0) {
      return jobs;
    }
    return jobs.filter((j) => states.includes(j.state));
  }

  /**
   * Gets a specific job.
   */
  async getJob(botId: BotId, jobId: BotJobId): Promise<BotJob | undefined> {
    const jobs = await this.store.loadJobs(botId);
    return jobs.find((j) => j.id === jobId);
  }

  /**
   * Checks if a job can be safely retried (for interrupted/failed jobs).
   */
  canRetry(job: BotJob): { allowed: boolean; reason?: string } {
    if (!['blocked', 'failed', 'interrupted'].includes(job.state)) {
      return { allowed: false, reason: `Job is ${job.state}, not in a retriable state` };
    }

    const bot = this.store.get(job.botId);
    if (!bot) {
      return { allowed: false, reason: 'Bot no longer exists' };
    }

    if (bot.archived) {
      return { allowed: false, reason: 'Bot has been archived' };
    }

    return { allowed: true };
  }

  /**
   * Revokes a grant from a job.
   */
  async revokeGrant(botId: BotId, jobId: BotJobId, grantId: string): Promise<BotJob> {
    const jobs = await this.store.loadJobs(botId);
    const job = jobs.find((j) => j.id === jobId);
    if (!job) {
      throw new Error(`Job not found: ${jobId}`);
    }

    const grant = job.grants.find((g) => g.id === grantId);
    if (!grant) {
      throw new Error(`Grant not found: ${grantId}`);
    }

    if (grant.revokedAt) {
      throw new Error('Grant already revoked');
    }

    grant.revokedAt = Date.now();
    grant.version++;
    job.updatedAt = Date.now();

    if (job.state === 'running' || job.state === 'awaiting') {
      job.state = 'interrupted';
      job.stateDetail = `Grant ${grantId} revoked`;
    }

    await this.store.saveJobs(botId, jobs);
    this.log('info', `revoked grant ${grantId} from job ${jobId}`);

    return job;
  }
}
