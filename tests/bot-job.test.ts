import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotStore } from '../src/main/bot-store';
import { BotSelectorService } from '../src/main/bot-selector';
import { BotJobService, type RunnerQualification } from '../src/main/bot-job';
import type { BotProfile, JobProposal } from '../src/shared/bot-types';

describe('BotJobService', () => {
  let tempDir: string;
  let store: BotStore;
  let selector: BotSelectorService;
  let service: BotJobService;
  let testBot: BotProfile;
  let confirmedProposal: JobProposal;

  const linuxQualification: RunnerQualification = {
    hostId: 'local',
    harness: 'claude',
    os: 'linux',
    qualified: true,
    qualificationProbe: 's0-codex-linux-v1',
    qualificationTime: Date.now()
  };

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'bot-job-test-'));
    store = new BotStore(tempDir);
    await store.load();
    selector = new BotSelectorService({ store, log: () => undefined });

    service = new BotJobService({
      store,
      selector,
      log: () => undefined,
      getRunnerQualification: (harness) => (harness === 'claude' ? linuxQualification : undefined),
      getCurrentUserId: () => 'test-user'
    });

    testBot = await store.create({
      name: 'Test Bot',
      role: 'Test role',
      skills: [],
      defaultHarness: 'claude'
    });

    const proposal = selector.createProposal({
      botId: testBot.id,
      conversationId: 'conv-123',
      brief: 'Review the authentication module',
      projectId: '/test/project',
      requestedGrants: [{ projectId: '/test/project', access: 'read', reason: 'Main project' }]
    });
    confirmedProposal = selector.confirmProposal(proposal.id);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('preflight', () => {
    it('passes for a valid confirmed proposal', async () => {
      const result = await service.preflight(confirmedProposal.id);

      expect(result.passed).toBe(true);
      expect(result.blocked).toBe(false);
      expect(result.checks.every((c) => c.status !== 'fail')).toBe(true);
      expect(result.resolvedConfig.harness).toBe('claude');
      expect(result.resolvedConfig.projectRoot).toBe('/test/project');
    });

    it('fails for non-existent proposal', async () => {
      const result = await service.preflight('nonexistent');

      expect(result.passed).toBe(false);
      expect(result.blocked).toBe(true);
      expect(result.blockReason).toBe('Proposal not found');
    });

    it('fails for unconfirmed proposal', async () => {
      const pending = selector.createProposal({
        botId: testBot.id,
        conversationId: 'conv-456',
        brief: 'Another review',
        projectId: '/test/project2'
      });

      const result = await service.preflight(pending.id);

      expect(result.passed).toBe(false);
      expect(result.blocked).toBe(true);
      expect(result.blockReason).toContain('pending, not confirmed');
    });

    it('fails for archived bot', async () => {
      await store.archive(testBot.id);

      const result = await service.preflight(confirmedProposal.id);

      expect(result.passed).toBe(false);
      expect(result.checks.find((c) => c.name === 'bot')?.status).toBe('fail');
    });

    it('fails for unqualified runner', async () => {
      const piBot = await store.create({
        name: 'Pi Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'pi'
      });

      const proposal = selector.createProposal({
        botId: piBot.id,
        conversationId: 'conv-789',
        brief: 'Review',
        projectId: '/test/project',
        harness: 'pi'
      });
      selector.confirmProposal(proposal.id);

      const result = await service.preflight(proposal.id);

      expect(result.passed).toBe(false);
      expect(result.checks.find((c) => c.name === 'runner')?.status).toBe('fail');
    });

    it('warns about bot version change', async () => {
      await store.update(testBot.id, { role: 'Updated role' });

      const result = await service.preflight(confirmedProposal.id);

      expect(result.passed).toBe(true);
      expect(result.warnings.some((w) => w.includes('updated since proposal'))).toBe(true);
    });
  });

  describe('createJob', () => {
    it('creates a job after successful preflight', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-001');

      expect(job.id).toMatch(/^job-[a-z0-9]+$/);
      expect(job.botId).toBe(testBot.id);
      expect(job.brief).toBe('Review the authentication module');
      expect(job.state).toBe('preflight');
      expect(job.grants).toHaveLength(1);
      expect(job.grants[0].access).toBe('read');
    });

    it('returns existing job for same receipt key', async () => {
      const job1 = await service.createJob(confirmedProposal.id, 'action-001');
      const job2 = await service.createJob(confirmedProposal.id, 'action-001');

      expect(job1.id).toBe(job2.id);
    });

    it('throws for same receipt key with different payload', async () => {
      await service.createJob(confirmedProposal.id, 'action-001');

      const otherProposal = selector.createProposal({
        botId: testBot.id,
        conversationId: 'conv-other',
        brief: 'Different review',
        projectId: '/test/other-project'
      });
      selector.confirmProposal(otherProposal.id);

      await expect(service.createJob(otherProposal.id, 'action-001')).rejects.toThrow(
        'different payload'
      );
    });

    it('throws for failed preflight', async () => {
      await store.archive(testBot.id);

      await expect(service.createJob(confirmedProposal.id, 'action-002')).rejects.toThrow(
        'Preflight failed'
      );
    });

    it('links job to proposal', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-003');

      expect(confirmedProposal.jobId).toBe(job.id);
    });
  });

  describe('updateJobState', () => {
    it('updates state with valid transition', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-004');

      const updated = await service.updateJobState(testBot.id, job.id, 'queued');

      expect(updated.state).toBe('queued');
      expect(updated.updatedAt).toBeGreaterThanOrEqual(job.updatedAt);
    });

    it('throws for invalid transition', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-005');

      await expect(service.updateJobState(testBot.id, job.id, 'completed')).rejects.toThrow(
        'Invalid state transition'
      );
    });

    it('increments attempts on starting', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-006');
      await service.updateJobState(testBot.id, job.id, 'queued');

      const started = await service.updateJobState(testBot.id, job.id, 'starting');

      expect(started.attempts).toBe(1);
    });

    it('sets completedAt on terminal states', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-007');
      await service.updateJobState(testBot.id, job.id, 'queued');
      await service.updateJobState(testBot.id, job.id, 'starting');
      await service.updateJobState(testBot.id, job.id, 'running');

      const completed = await service.updateJobState(testBot.id, job.id, 'completed');

      expect(completed.completedAt).toBeDefined();
      expect(completed.outcome).toBe('success');
    });
  });

  describe('bindSession', () => {
    it('binds a session to the job', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-008');

      const bound = await service.bindSession(testBot.id, job.id, 'session-123');

      expect(bound.sessionRef).toBe('session-123');
    });
  });

  describe('bindWorkspace', () => {
    it('binds workspace and updates grants', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-009');

      const bound = await service.bindWorkspace(testBot.id, job.id, '/workspaces/job-workspace');

      expect(bound.workspaceRef).toBe('/workspaces/job-workspace');
      expect(bound.grants[0].workspaceRef).toBe('/workspaces/job-workspace');
    });
  });

  describe('canRetry', () => {
    it('allows retry for failed jobs', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-010');
      await service.updateJobState(testBot.id, job.id, 'queued');
      await service.updateJobState(testBot.id, job.id, 'starting');
      const failed = await service.updateJobState(testBot.id, job.id, 'failed', 'Test failure');

      const result = service.canRetry(failed);

      expect(result.allowed).toBe(true);
    });

    it('disallows retry for running jobs', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-011');
      await service.updateJobState(testBot.id, job.id, 'queued');
      await service.updateJobState(testBot.id, job.id, 'starting');
      const running = await service.updateJobState(testBot.id, job.id, 'running');

      const result = service.canRetry(running);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('not in a retriable state');
    });

    it('disallows retry if bot is archived', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-012');
      await service.updateJobState(testBot.id, job.id, 'queued');
      await service.updateJobState(testBot.id, job.id, 'starting');
      const failed = await service.updateJobState(testBot.id, job.id, 'failed');

      await store.archive(testBot.id);

      const result = service.canRetry(failed);

      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('archived');
    });
  });

  describe('revokeGrant', () => {
    it('revokes a grant and interrupts running job', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-013');
      await service.updateJobState(testBot.id, job.id, 'queued');
      await service.updateJobState(testBot.id, job.id, 'starting');
      await service.updateJobState(testBot.id, job.id, 'running');

      const updated = await service.revokeGrant(testBot.id, job.id, job.grants[0].id);

      expect(updated.grants[0].revokedAt).toBeDefined();
      expect(updated.state).toBe('interrupted');
      expect(updated.stateDetail).toContain('revoked');
    });

    it('throws for already revoked grant', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-014');
      await service.revokeGrant(testBot.id, job.id, job.grants[0].id);

      await expect(service.revokeGrant(testBot.id, job.id, job.grants[0].id)).rejects.toThrow(
        'already revoked'
      );
    });
  });

  describe('listJobs', () => {
    it('lists all jobs for a bot', async () => {
      await service.createJob(confirmedProposal.id, 'action-015');

      const proposal2 = selector.createProposal({
        botId: testBot.id,
        conversationId: 'conv-other',
        brief: 'Second review',
        projectId: '/test/project2'
      });
      selector.confirmProposal(proposal2.id);
      await service.createJob(proposal2.id, 'action-016');

      const jobs = await service.listJobs(testBot.id);

      expect(jobs).toHaveLength(2);
    });

    it('filters by state', async () => {
      const job = await service.createJob(confirmedProposal.id, 'action-017');
      await service.updateJobState(testBot.id, job.id, 'queued');

      const proposal2 = selector.createProposal({
        botId: testBot.id,
        conversationId: 'conv-other2',
        brief: 'Third review',
        projectId: '/test/project3'
      });
      selector.confirmProposal(proposal2.id);
      await service.createJob(proposal2.id, 'action-018');

      const queuedJobs = await service.listJobs(testBot.id, ['queued']);
      const preflightJobs = await service.listJobs(testBot.id, ['preflight']);

      expect(queuedJobs).toHaveLength(1);
      expect(preflightJobs).toHaveLength(1);
    });
  });
});
