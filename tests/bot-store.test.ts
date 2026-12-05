/**
 * Tests for BotStore: bot profile persistence, CRUD operations, and versioning.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotStore } from '../src/main/bot-store';
import type { BotProfile } from '../src/shared/bot-types';
import { REVIEW_BOT_TEMPLATE } from '../src/shared/bot-types';

describe('BotStore', () => {
  let userData: string;
  let store: BotStore;

  beforeEach(async () => {
    userData = mkdtempSync(join(tmpdir(), 'bot-store-test-'));
    store = new BotStore(userData);
    await store.load();
  });

  afterEach(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  describe('load', () => {
    it('creates the bots directory on first load', async () => {
      expect(existsSync(join(userData, 'bots'))).toBe(true);
    });

    it('returns empty list when no bots exist', () => {
      expect(store.list()).toEqual([]);
    });

    it('loads existing bots from disk', async () => {
      const bot: BotProfile = {
        id: 'test-bot-1',
        version: 1,
        name: 'Test Bot',
        role: 'A test bot',
        skills: [],
        defaultHarness: 'claude',
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      writeFileSync(join(userData, 'bots.json'), JSON.stringify([bot]));

      const newStore = new BotStore(userData);
      const bots = await newStore.load();

      expect(bots).toHaveLength(1);
      expect(bots[0].id).toBe('test-bot-1');
    });

    it('filters out malformed entries', async () => {
      const validBot: BotProfile = {
        id: 'valid-bot',
        version: 1,
        name: 'Valid',
        role: 'Valid bot',
        skills: [],
        defaultHarness: 'claude',
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      writeFileSync(
        join(userData, 'bots.json'),
        JSON.stringify([validBot, { invalid: true }, { id: 'bad/id' }, null])
      );

      const newStore = new BotStore(userData);
      const bots = await newStore.load();

      expect(bots).toHaveLength(1);
      expect(bots[0].id).toBe('valid-bot');
    });
  });

  describe('create', () => {
    it('creates a bot with generated ID and timestamps', async () => {
      const bot = await store.create({
        name: 'New Bot',
        role: 'A new bot for testing',
        skills: [],
        defaultHarness: 'pi'
      });

      expect(bot.id).toMatch(/^[a-z0-9]{12}$/);
      expect(bot.version).toBe(1);
      expect(bot.name).toBe('New Bot');
      expect(bot.createdAt).toBeLessThanOrEqual(Date.now());
      expect(bot.updatedAt).toBe(bot.createdAt);
    });

    it('persists the bot to disk', async () => {
      await store.create({
        name: 'Persisted Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      const data = JSON.parse(readFileSync(join(userData, 'bots.json'), 'utf8'));
      expect(data).toHaveLength(1);
      expect(data[0].name).toBe('Persisted Bot');
    });

    it('creates the bot directory', async () => {
      const bot = await store.create({
        name: 'Dir Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      expect(existsSync(join(userData, 'bots', bot.id))).toBe(true);
    });
  });

  describe('createFromTemplate', () => {
    it('creates a bot from the Review Bot template', async () => {
      const bot = await store.createFromTemplate('review-bot');

      expect(bot.name).toBe(REVIEW_BOT_TEMPLATE.name);
      expect(bot.role).toBe(REVIEW_BOT_TEMPLATE.role);
      expect(bot.defaultHarness).toBe(REVIEW_BOT_TEMPLATE.suggestedHarness);
    });

    it('rejects unknown templates', async () => {
      await expect(store.createFromTemplate('unknown')).rejects.toThrow('Unknown template');
    });
  });

  describe('update', () => {
    it('updates a bot and increments version', async () => {
      const bot = await store.create({
        name: 'Original',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      const updated = await store.update(bot.id, { name: 'Updated' });

      expect(updated.name).toBe('Updated');
      expect(updated.version).toBe(2);
      expect(updated.updatedAt).toBeGreaterThanOrEqual(bot.updatedAt);
    });

    it('persists updates to disk', async () => {
      const bot = await store.create({
        name: 'Original',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      await store.update(bot.id, { name: 'Updated' });

      const data = JSON.parse(readFileSync(join(userData, 'bots.json'), 'utf8'));
      expect(data[0].name).toBe('Updated');
    });

    it('rejects updates to non-existent bots', async () => {
      await expect(store.update('nonexistent', { name: 'Fail' })).rejects.toThrow('Bot not found');
    });

    it('rejects updates to archived bots', async () => {
      const bot = await store.create({
        name: 'To Archive',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      await store.archive(bot.id);

      await expect(store.update(bot.id, { name: 'Fail' })).rejects.toThrow('Cannot edit an archived bot');
    });
  });

  describe('archive and unarchive', () => {
    it('archives a bot', async () => {
      const bot = await store.create({
        name: 'To Archive',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      const archived = await store.archive(bot.id);

      expect(archived.archived).toBe(true);
      expect(archived.archivedAt).toBeDefined();
    });

    it('unarchives a bot', async () => {
      const bot = await store.create({
        name: 'To Archive',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      await store.archive(bot.id);

      const unarchived = await store.unarchive(bot.id);

      expect(unarchived.archived).toBeUndefined();
      expect(unarchived.archivedAt).toBeUndefined();
    });

    it('listActive returns only non-archived bots', async () => {
      await store.create({ name: 'Active', role: 'Test', skills: [], defaultHarness: 'claude' });
      const toArchive = await store.create({
        name: 'Archived',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      await store.archive(toArchive.id);

      const active = store.listActive();

      expect(active).toHaveLength(1);
      expect(active[0].name).toBe('Active');
    });

    it('listArchived returns only archived bots', async () => {
      await store.create({ name: 'Active', role: 'Test', skills: [], defaultHarness: 'claude' });
      const toArchive = await store.create({
        name: 'Archived',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      await store.archive(toArchive.id);

      const archived = store.listArchived();

      expect(archived).toHaveLength(1);
      expect(archived[0].name).toBe('Archived');
    });
  });

  describe('conversations', () => {
    it('loads empty conversations for new bot', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      const conversations = await store.loadConversations(bot.id);

      expect(conversations).toEqual([]);
    });

    it('saves and loads conversations', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      const conversation = {
        id: 'conv-1',
        botId: bot.id,
        botVersion: 1,
        sessionRef: 'session-1',
        chatSafe: true as const,
        harness: 'claude' as const,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await store.saveConversations(bot.id, [conversation]);
      const loaded = await store.loadConversations(bot.id);

      expect(loaded).toHaveLength(1);
      expect(loaded[0].id).toBe('conv-1');
    });
  });

  describe('jobs', () => {
    it('loads empty jobs for new bot', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      const jobs = await store.loadJobs(bot.id);

      expect(jobs).toEqual([]);
    });

    it('saves and loads jobs', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      const job = {
        id: 'job-1',
        botId: bot.id,
        botVersion: 1,
        brief: 'Test job',
        projectId: '/test/project',
        harness: 'claude' as const,
        permissionMode: 'ask' as const,
        sessionRef: 'session-1',
        workspaceRef: '/test/workspace',
        grants: [],
        state: 'draft' as const,
        attempts: 0,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      await store.saveJobs(bot.id, [job]);
      const loaded = await store.loadJobs(bot.id);

      expect(loaded).toHaveLength(1);
      expect(loaded[0].id).toBe('job-1');
    });
  });

  describe('preferences', () => {
    it('loads empty preferences for new bot', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      const prefs = await store.loadPreferences(bot.id);

      expect(prefs).toEqual({});
    });

    it('saves and loads preferences', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      const prefs = { reviewStyle: 'concise', preferredLanguage: 'typescript' };

      await store.savePreferences(bot.id, prefs);
      const loaded = await store.loadPreferences(bot.id);

      expect(loaded).toEqual(prefs);
    });
  });

  describe('audit events', () => {
    it('loads empty audit events for nonexistent job', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });

      const events = await store.loadAuditEvents(bot.id, 'nonexistent-job');

      expect(events).toEqual([]);
    });

    it('appends and loads audit events', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      const event: import('../src/shared/bot-types').EvidenceEvent = {
        id: 'evt-1',
        jobId: 'job-1',
        actor: 'owner',
        kind: 'grant.issued',
        timestamp: Date.now(),
        reason: 'test-project: write access'
      };

      await store.appendAuditEvent(bot.id, 'job-1', event);
      const events = await store.loadAuditEvents(bot.id, 'job-1');

      expect(events).toHaveLength(1);
      expect(events[0].id).toBe('evt-1');
      expect(events[0].kind).toBe('grant.issued');
    });

    it('appends multiple audit events', async () => {
      const bot = await store.create({
        name: 'Bot',
        role: 'Test',
        skills: [],
        defaultHarness: 'claude'
      });
      const event1: import('../src/shared/bot-types').EvidenceEvent = {
        id: 'evt-1',
        jobId: 'job-1',
        actor: 'system',
        kind: 'job.started',
        timestamp: Date.now()
      };
      const event2: import('../src/shared/bot-types').EvidenceEvent = {
        id: 'evt-2',
        jobId: 'job-1',
        actor: 'owner',
        kind: 'grant.issued',
        timestamp: Date.now() + 1000,
        reason: 'test-project grant'
      };

      await store.appendAuditEvent(bot.id, 'job-1', event1);
      await store.appendAuditEvent(bot.id, 'job-1', event2);
      const events = await store.loadAuditEvents(bot.id, 'job-1');

      expect(events).toHaveLength(2);
      expect(events.map((e) => e.id)).toEqual(['evt-1', 'evt-2']);
    });
  });
});
