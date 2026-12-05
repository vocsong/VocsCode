import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotStore } from '../src/main/bot-store';
import { BotSelectorService } from '../src/main/bot-selector';
import type { BotProfile } from '../src/shared/bot-types';

describe('BotSelectorService', () => {
  let tempDir: string;
  let store: BotStore;
  let service: BotSelectorService;
  let testBot: BotProfile;

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'bot-selector-test-'));
    store = new BotStore(tempDir);
    await store.load();
    service = new BotSelectorService({ store, log: () => undefined });

    testBot = await store.create({
      name: 'Test Bot',
      role: 'Test role',
      skills: [],
      defaultHarness: 'claude'
    });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('selectBot', () => {
    it('selects a bot and returns it', () => {
      const selected = service.selectBot(testBot.id);
      expect(selected.id).toBe(testBot.id);
      expect(service.getSelectedBot()?.id).toBe(testBot.id);
    });

    it('throws for non-existent bot', () => {
      expect(() => service.selectBot('nonexistent')).toThrow('Bot not found');
    });

    it('throws for archived bot', async () => {
      await store.archive(testBot.id);
      expect(() => service.selectBot(testBot.id)).toThrow('archived bot');
    });

    it('throws for bot with unsupported harness', async () => {
      const codexBot = await store.create({
        name: 'Codex Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'codex'
      });
      expect(() => service.selectBot(codexBot.id)).toThrow('does not support chat-safe mode');
    });
  });

  describe('clearSelection', () => {
    it('clears the selected bot', () => {
      service.selectBot(testBot.id);
      expect(service.getSelectedBot()).toBeDefined();

      service.clearSelection();
      expect(service.getSelectedBot()).toBeUndefined();
    });
  });

  describe('listSelectableBots', () => {
    it('returns only bots with supported harnesses', async () => {
      const piBot = await store.create({
        name: 'Pi Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'pi'
      });
      await store.create({
        name: 'Codex Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'codex'
      });

      const selectable = service.listSelectableBots();
      const ids = selectable.map((b) => b.id);

      expect(ids).toContain(testBot.id);
      expect(ids).toContain(piBot.id);
      expect(ids).not.toContain('codex-bot');
    });

    it('excludes archived bots', async () => {
      await store.archive(testBot.id);

      const selectable = service.listSelectableBots();
      expect(selectable.find((b) => b.id === testBot.id)).toBeUndefined();
    });
  });

  describe('createProposal', () => {
    it('creates a pending proposal', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Review the authentication module',
        projectId: '/test/project'
      });

      expect(proposal.id).toMatch(/^prop-[a-z0-9]+$/);
      expect(proposal.botId).toBe(testBot.id);
      expect(proposal.botVersion).toBe(testBot.version);
      expect(proposal.brief).toBe('Review the authentication module');
      expect(proposal.status).toBe('pending');
      expect(proposal.requestedGrants).toHaveLength(1);
      expect(proposal.requestedGrants[0].access).toBe('read');
    });

    it('includes custom grants', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Cross-repo review',
        projectId: '/test/project-a',
        requestedGrants: [
          { projectId: '/test/project-a', access: 'read', reason: 'Main project' },
          { projectId: '/test/project-b', access: 'read', reason: 'Dependency check' }
        ]
      });

      expect(proposal.requestedGrants).toHaveLength(2);
    });

    it('throws for archived bot', async () => {
      await store.archive(testBot.id);

      expect(() =>
        service.createProposal({
          botId: testBot.id,
          conversationId: 'conv-123',
          brief: 'Test',
          projectId: '/test'
        })
      ).toThrow('Archived bot cannot propose jobs');
    });
  });

  describe('validateProposal', () => {
    it('validates a complete proposal', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Review code',
        projectId: '/test/project'
      });

      const result = service.validateProposal(proposal.id);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('reports missing brief', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: '   ',
        projectId: '/test/project'
      });

      const result = service.validateProposal(proposal.id);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Job brief is required');
    });

    it('reports unresolved items', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Review code',
        projectId: '/test/project',
        unresolvedItems: ['Which branch to review?', 'Need write access?']
      });

      const result = service.validateProposal(proposal.id);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('Unresolved items'))).toBe(true);
    });

    it('warns about bot version change', async () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Review code',
        projectId: '/test/project'
      });

      await store.update(testBot.id, { role: 'Updated role' });

      const result = service.validateProposal(proposal.id);
      expect(result.valid).toBe(true);
      expect(result.warnings.some((w) => w.includes('updated since proposal'))).toBe(true);
    });

    it('reports non-existent proposal', () => {
      const result = service.validateProposal('nonexistent');
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Proposal not found');
    });
  });

  describe('confirmProposal', () => {
    it('confirms a valid proposal', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Review code',
        projectId: '/test/project'
      });

      const confirmed = service.confirmProposal(proposal.id);
      expect(confirmed.status).toBe('confirmed');
      expect(confirmed.resolvedAt).toBeDefined();
    });

    it('throws for invalid proposal', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: '',
        projectId: '/test/project'
      });

      expect(() => service.confirmProposal(proposal.id)).toThrow('Cannot confirm invalid proposal');
    });

    it('throws for non-existent proposal', () => {
      expect(() => service.confirmProposal('nonexistent')).toThrow('Proposal not found');
    });
  });

  describe('rejectProposal', () => {
    it('rejects a pending proposal', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Review code',
        projectId: '/test/project'
      });

      const rejected = service.rejectProposal(proposal.id, 'Not needed');
      expect(rejected.status).toBe('rejected');
      expect(rejected.resolvedAt).toBeDefined();
    });

    it('throws for already resolved proposal', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Review code',
        projectId: '/test/project'
      });

      service.confirmProposal(proposal.id);
      expect(() => service.rejectProposal(proposal.id)).toThrow('Cannot reject proposal in confirmed state');
    });
  });

  describe('expireOldProposals', () => {
    it('expires proposals older than the threshold', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Old proposal',
        projectId: '/test/project'
      });

      (proposal as { proposedAt: number }).proposedAt = Date.now() - 2 * 60 * 60 * 1000;

      const expired = service.expireOldProposals(60 * 60 * 1000);
      expect(expired).toBe(1);
      expect(service.getProposal(proposal.id)?.status).toBe('expired');
    });

    it('does not expire recent proposals', () => {
      service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-123',
        brief: 'Recent proposal',
        projectId: '/test/project'
      });

      const expired = service.expireOldProposals(60 * 60 * 1000);
      expect(expired).toBe(0);
    });
  });

  describe('listPendingProposals', () => {
    it('lists all pending proposals', () => {
      service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-1',
        brief: 'Proposal 1',
        projectId: '/test'
      });
      service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-2',
        brief: 'Proposal 2',
        projectId: '/test'
      });

      const pending = service.listPendingProposals();
      expect(pending).toHaveLength(2);
    });

    it('filters by bot ID', async () => {
      const otherBot = await store.create({
        name: 'Other Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-1',
        brief: 'Test proposal',
        projectId: '/test'
      });
      service.createProposal({
        botId: otherBot.id,
        conversationId: 'conv-2',
        brief: 'Other proposal',
        projectId: '/test'
      });

      const pending = service.listPendingProposals(testBot.id);
      expect(pending).toHaveLength(1);
      expect(pending[0].botId).toBe(testBot.id);
    });

    it('excludes resolved proposals', () => {
      const proposal = service.createProposal({
        botId: testBot.id,
        conversationId: 'conv-1',
        brief: 'Test',
        projectId: '/test'
      });

      service.confirmProposal(proposal.id);

      const pending = service.listPendingProposals();
      expect(pending).toHaveLength(0);
    });
  });
});
