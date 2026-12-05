/**
 * Tests for BotJobRunner: session integration and process outcome observation.
 *
 * Key test scenarios:
 * - Starting a job creates a controlled session
 * - Stopping a job waits for process outcome observation
 * - Stop/interrupt races are handled properly
 * - Completion events are recorded correctly
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BotJobRunner, type BotJobRunnerDeps } from '../src/main/bot-job-runner';
import type { BotJobService, PreflightResult } from '../src/main/bot-job';
import type { SessionManager } from '../src/main/session-manager';
import type { SessionMeta } from '../src/shared/types';

function createMockSessionMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's_test123',
    title: 'Test Session',
    config: {
      harness: 'claude',
      projectRoot: '/test/project',
      permissionMode: 'plan'
    },
    cwd: '/test/project',
    status: 'idle',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    harnessRef: {},
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      turns: 0
    },
    ...overrides
  };
}

function createMockPreflightResult(passed = true): PreflightResult {
  return {
    passed,
    blocked: !passed,
    checks: passed ? [{ name: 'all', status: 'pass' }] : [{ name: 'all', status: 'fail' }],
    warnings: [],
    resolvedConfig: {
      harness: 'claude',
      model: { provider: 'anthropic', model: 'claude-sonnet-4-20250514' },
      permissionMode: 'plan',
      projectRoot: '/test/project',
      grants: [{ projectId: 'test-project', access: 'write' }]
    }
  };
}

function createMockDeps(): BotJobRunnerDeps & {
  jobService: ReturnType<typeof vi.mocked<BotJobService>>;
  sessionManager: ReturnType<typeof vi.mocked<SessionManager>>;
} {
  const jobService = {
    updateJobState: vi.fn().mockResolvedValue(undefined),
    bindSession: vi.fn().mockResolvedValue(undefined),
    bindWorkspace: vi.fn().mockResolvedValue(undefined)
  } as unknown as ReturnType<typeof vi.mocked<BotJobService>>;

  const sessionManager = {
    createControlled: vi.fn().mockResolvedValue(createMockSessionMeta()),
    interruptControlled: vi.fn().mockResolvedValue(undefined)
  } as unknown as ReturnType<typeof vi.mocked<SessionManager>>;

  return {
    jobService,
    sessionManager,
    log: vi.fn()
  };
}

describe('BotJobRunner', () => {
  let deps: ReturnType<typeof createMockDeps>;
  let runner: BotJobRunner;

  beforeEach(() => {
    deps = createMockDeps();
    runner = new BotJobRunner(deps);
  });

  describe('startJob', () => {
    it('creates a controlled session when preflight passes', async () => {
      const result = await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      expect(result.success).toBe(true);
      expect(result.sessionId).toBe('s_test123');
      expect(deps.sessionManager.createControlled).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            harness: 'claude',
            projectRoot: '/test/project',
            permissionMode: 'plan'
          })
        }),
        expect.any(String),
        '/test/project'
      );
    });

    it('transitions job state to starting then running', async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      expect(deps.jobService.updateJobState).toHaveBeenNthCalledWith(1, 'bot-1', 'job-1', 'starting');
      expect(deps.jobService.updateJobState).toHaveBeenNthCalledWith(2, 'bot-1', 'job-1', 'running');
    });

    it('binds session and workspace to job', async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      expect(deps.jobService.bindSession).toHaveBeenCalledWith('bot-1', 'job-1', 's_test123');
      expect(deps.jobService.bindWorkspace).toHaveBeenCalledWith('bot-1', 'job-1', '/test/project');
    });

    it('rejects if preflight did not pass', async () => {
      const result = await runner.startJob('bot-1', 'job-1', createMockPreflightResult(false));

      expect(result.success).toBe(false);
      expect(result.error).toBe('Preflight did not pass');
      expect(deps.sessionManager.createControlled).not.toHaveBeenCalled();
    });

    it('handles session creation failure', async () => {
      deps.sessionManager.createControlled = vi.fn().mockRejectedValue(new Error('Session creation failed'));

      const result = await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      expect(result.success).toBe(false);
      expect(result.error).toContain('Session creation failed');
      expect(deps.jobService.updateJobState).toHaveBeenLastCalledWith(
        'bot-1',
        'job-1',
        'failed',
        expect.any(String)
      );
    });

    it('tracks active job after successful start', async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      expect(runner.isJobActive('job-1')).toBe(true);
      expect(runner.getJobSessionId('job-1')).toBe('s_test123');
      expect(runner.getJobOperationId('job-1')).toBeDefined();
    });
  });

  describe('stopJob', () => {
    beforeEach(async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));
    });

    it('interrupts the controlled session and observes outcome', async () => {
      const result = await runner.stopJob('bot-1', 'job-1');

      expect(result.success).toBe(true);
      expect(result.outcomeObserved).toBe(true);
      expect(result.finalState).toBe('interrupted');
      expect(deps.sessionManager.interruptControlled).toHaveBeenCalledWith(
        's_test123',
        expect.any(String)
      );
    });

    it('transitions job state to interrupted with outcome', async () => {
      await runner.stopJob('bot-1', 'job-1');

      expect(deps.jobService.updateJobState).toHaveBeenCalledWith(
        'bot-1',
        'job-1',
        'interrupted'
      );
    });

    it('removes job from active tracking after stop', async () => {
      expect(runner.isJobActive('job-1')).toBe(true);

      await runner.stopJob('bot-1', 'job-1');

      expect(runner.isJobActive('job-1')).toBe(false);
    });

    it('returns failure for non-active jobs', async () => {
      const result = await runner.stopJob('bot-1', 'job-nonexistent');

      expect(result.success).toBe(false);
      expect(result.outcomeObserved).toBe(false);
      expect(result.error).toBe('Job is not active');
    });

    it('handles interrupt failure', async () => {
      deps.sessionManager.interruptControlled = vi.fn().mockRejectedValue(new Error('Interrupt failed'));

      const result = await runner.stopJob('bot-1', 'job-1');

      expect(result.success).toBe(false);
      expect(result.outcomeObserved).toBe(false);
      expect(result.error).toContain('Interrupt failed');
    });
  });

  describe('recordCompletion', () => {
    beforeEach(async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));
    });

    it('records successful completion', async () => {
      await runner.recordCompletion('job-1', 'success');

      expect(deps.jobService.updateJobState).toHaveBeenLastCalledWith(
        'bot-1',
        'job-1',
        'completed'
      );
      expect(runner.isJobActive('job-1')).toBe(false);
    });

    it('records blocked completion', async () => {
      await runner.recordCompletion('job-1', 'blocked');

      expect(deps.jobService.updateJobState).toHaveBeenLastCalledWith(
        'bot-1',
        'job-1',
        'blocked'
      );
    });

    it('records failed completion', async () => {
      await runner.recordCompletion('job-1', 'failed');

      expect(deps.jobService.updateJobState).toHaveBeenLastCalledWith(
        'bot-1',
        'job-1',
        'failed'
      );
    });

    it('handles completion for unknown job gracefully', async () => {
      await expect(runner.recordCompletion('job-unknown', 'success')).resolves.not.toThrow();
    });
  });

  describe('stop/interrupt races', () => {
    it('handles stop after job naturally completed', async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      await runner.recordCompletion('job-1', 'success');

      const result = await runner.stopJob('bot-1', 'job-1');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Job is not active');
    });

    it('handles double stop attempts', async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      const result1 = await runner.stopJob('bot-1', 'job-1');
      expect(result1.success).toBe(true);

      const result2 = await runner.stopJob('bot-1', 'job-1');
      expect(result2.success).toBe(false);
      expect(result2.error).toBe('Job is not active');
    });

    it('tracks outcome observation correctly through races', async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));

      expect(runner.isOutcomeObserved('job-1')).toBe(false);

      await runner.stopJob('bot-1', 'job-1');

      expect(runner.isOutcomeObserved('job-1')).toBe(false);
    });
  });

  describe('listActiveJobs', () => {
    it('returns empty array when no jobs active', () => {
      expect(runner.listActiveJobs()).toEqual([]);
    });

    it('returns active job IDs', async () => {
      await runner.startJob('bot-1', 'job-1', createMockPreflightResult(true));
      deps.sessionManager.createControlled = vi.fn().mockResolvedValue(createMockSessionMeta({ id: 's_test456' }));
      await runner.startJob('bot-1', 'job-2', createMockPreflightResult(true));

      const activeJobs = runner.listActiveJobs();

      expect(activeJobs).toHaveLength(2);
      expect(activeJobs).toContain('job-1');
      expect(activeJobs).toContain('job-2');
    });
  });
});
