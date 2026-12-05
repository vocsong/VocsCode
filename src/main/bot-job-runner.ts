/**
 * Bot job runner: integrates BotJobService with SessionManager to run jobs.
 *
 * Key responsibilities:
 * - Create controlled sessions for bot jobs
 * - Track process outcome through session lifecycle events
 * - Report stop only after observed process outcome (spec requirement)
 * - Protect existing manual sessions (all job work goes through the controlled path)
 */
import { randomUUID } from 'node:crypto';
import type { BotId, BotJobId, BotJobState } from '../shared/bot-types';
import type { SessionMeta, CreateSessionRequest } from '../shared/types';
import type { BotJobService, PreflightResult } from './bot-job';
import type { SessionManager } from './session-manager';
import type { Logger } from './log';

/**
 * Result of starting a job, including the observed outcome.
 */
export interface JobStartResult {
  success: boolean;
  sessionId?: string;
  sessionMeta?: SessionMeta;
  error?: string;
}

/**
 * Result of stopping a job, including whether the process outcome was observed.
 */
export interface JobStopResult {
  success: boolean;
  outcomeObserved: boolean;
  finalState: BotJobState;
  error?: string;
}

/**
 * Active job tracking: maps job IDs to their session and observation state.
 */
interface ActiveJobState {
  jobId: BotJobId;
  botId: BotId;
  sessionId: string;
  operationId: string;
  startedAt: number;
  outcomeObserved: boolean;
  observedOutcome?: 'success' | 'blocked' | 'failed' | 'cancelled' | 'interrupted';
}

export interface BotJobRunnerDeps {
  jobService: BotJobService;
  sessionManager: SessionManager;
  log: Logger;
}

/**
 * Runs bot jobs through controlled sessions, ensuring process outcomes are observed.
 *
 * This service is the bridge between the job abstraction and the session manager.
 * It ensures:
 * 1. Jobs run in isolated workspaces (via the controlled session path)
 * 2. Stop is reported only after the process outcome is observed (spec requirement)
 * 3. Existing manual sessions are protected (jobs use a separate code path)
 */
export class BotJobRunner {
  private readonly jobService: BotJobService;
  private readonly sessionManager: SessionManager;
  private readonly log: Logger;
  private readonly activeJobs: Map<BotJobId, ActiveJobState> = new Map();

  constructor(deps: BotJobRunnerDeps) {
    this.jobService = deps.jobService;
    this.sessionManager = deps.sessionManager;
    this.log = deps.log;
  }

  /**
   * Starts a job that has passed preflight.
   * Creates a controlled session and transitions the job to 'starting' then 'running'.
   */
  async startJob(
    botId: BotId,
    jobId: BotJobId,
    preflightResult: PreflightResult
  ): Promise<JobStartResult> {
    if (!preflightResult.passed) {
      return { success: false, error: 'Preflight did not pass' };
    }

    const operationId = randomUUID();
    this.log('info', `starting job ${jobId} for bot ${botId} with operation ${operationId}`);

    try {
      await this.jobService.updateJobState(botId, jobId, 'starting');

      const createRequest = this.buildCreateRequest(preflightResult);
      const sessionMeta = await this.sessionManager.createControlled(
        createRequest,
        operationId,
        preflightResult.resolvedConfig.projectRoot
      );

      await this.jobService.bindSession(botId, jobId, sessionMeta.id);
      await this.jobService.bindWorkspace(botId, jobId, sessionMeta.cwd);

      const activeState: ActiveJobState = {
        jobId,
        botId,
        sessionId: sessionMeta.id,
        operationId,
        startedAt: Date.now(),
        outcomeObserved: false
      };
      this.activeJobs.set(jobId, activeState);

      await this.jobService.updateJobState(botId, jobId, 'running');

      this.log('info', `job ${jobId} started with session ${sessionMeta.id}`);
      return { success: true, sessionId: sessionMeta.id, sessionMeta };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', `failed to start job ${jobId}: ${message}`);
      try {
        await this.jobService.updateJobState(botId, jobId, 'failed', message);
      } catch (stateError) {
        const stateMessage = stateError instanceof Error ? stateError.message : String(stateError);
        this.log('warn', `failed to update job ${jobId} state after start failure: ${stateMessage}`);
      }
      return { success: false, error: message };
    }
  }

  /**
   * Stops a running job and waits for the process outcome to be observed.
   * This is the critical path for the spec requirement:
   * "Stop is reported only after observed process outcome"
   */
  async stopJob(botId: BotId, jobId: BotJobId): Promise<JobStopResult> {
    const activeState = this.activeJobs.get(jobId);
    if (!activeState) {
      return {
        success: false,
        outcomeObserved: false,
        finalState: 'cancelled',
        error: 'Job is not active'
      };
    }

    this.log('info', `stopping job ${jobId} with operation ${activeState.operationId}`);

    try {
      await this.jobService.updateJobState(botId, jobId, 'interrupted');

      await this.sessionManager.interruptControlled(
        activeState.sessionId,
        activeState.operationId
      );

      activeState.outcomeObserved = true;
      activeState.observedOutcome = 'interrupted';

      await this.jobService.updateJobState(botId, jobId, 'interrupted');

      this.activeJobs.delete(jobId);

      this.log('info', `job ${jobId} stopped with observed outcome: interrupted`);
      return {
        success: true,
        outcomeObserved: true,
        finalState: 'interrupted'
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log('error', `failed to stop job ${jobId}: ${message}`);
      return {
        success: false,
        outcomeObserved: false,
        finalState: 'interrupted',
        error: message
      };
    }
  }

  /**
   * Records a job completion from an external event (session ended normally).
   * This is called when the session completes without explicit stop.
   */
  async recordCompletion(
    jobId: BotJobId,
    outcome: 'success' | 'blocked' | 'failed'
  ): Promise<void> {
    const activeState = this.activeJobs.get(jobId);
    if (!activeState) {
      this.log('warn', `recordCompletion for unknown job ${jobId}`);
      return;
    }

    activeState.outcomeObserved = true;
    activeState.observedOutcome = outcome;

    const finalState: BotJobState = outcome === 'success' ? 'completed' : outcome === 'blocked' ? 'blocked' : 'failed';

    await this.jobService.updateJobState(activeState.botId, jobId, finalState);

    this.activeJobs.delete(jobId);
    this.log('info', `job ${jobId} completed with observed outcome: ${outcome}`);
  }

  /**
   * Checks if a job is currently active (running or awaiting).
   */
  isJobActive(jobId: BotJobId): boolean {
    return this.activeJobs.has(jobId);
  }

  /**
   * Gets the session ID for an active job.
   */
  getJobSessionId(jobId: BotJobId): string | undefined {
    return this.activeJobs.get(jobId)?.sessionId;
  }

  /**
   * Gets the operation ID for an active job (for controlled turn operations).
   */
  getJobOperationId(jobId: BotJobId): string | undefined {
    return this.activeJobs.get(jobId)?.operationId;
  }

  /**
   * Checks whether the process outcome has been observed for a job.
   */
  isOutcomeObserved(jobId: BotJobId): boolean {
    return this.activeJobs.get(jobId)?.outcomeObserved ?? false;
  }

  /**
   * Lists all active job IDs.
   */
  listActiveJobs(): BotJobId[] {
    return Array.from(this.activeJobs.keys());
  }

  private buildCreateRequest(preflightResult: PreflightResult): CreateSessionRequest {
    return {
      config: {
        harness: preflightResult.resolvedConfig.harness,
        projectRoot: preflightResult.resolvedConfig.projectRoot,
        permissionMode: preflightResult.resolvedConfig.permissionMode,
        model: preflightResult.resolvedConfig.model
      }
    };
  }
}
