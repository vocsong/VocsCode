import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BotStore } from '../src/main/bot-store';
import {
  BotConversationService,
  checkChatSafeSupport,
  createChatSafeSessionConfig
} from '../src/main/bot-conversation';
import type { HarnessId } from '../src/shared/harness-types';

describe('createChatSafeSessionConfig', () => {
  it('creates a config with chatSafe and plan mode', () => {
    const model = { provider: 'anthropic', model: 'claude-sonnet-4-20250514' };
    const config = createChatSafeSessionConfig({
      botId: 'test-bot',
      harness: 'claude',
      model,
      projectRoot: '/test/project'
    });

    expect(config.chatSafe).toBe(true);
    expect(config.botId).toBe('test-bot');
    expect(config.harness).toBe('claude');
    expect(config.model).toEqual(model);
    expect(config.projectRoot).toBe('/test/project');
    expect(config.permissionMode).toBe('plan');
  });

  it('allows undefined model', () => {
    const config = createChatSafeSessionConfig({
      botId: 'test-bot',
      harness: 'pi',
      projectRoot: '/test/project'
    });

    expect(config.model).toBeUndefined();
  });
});

describe('checkChatSafeSupport', () => {
  const supportedHarnesses: HarnessId[] = ['claude', 'pi'];
  const unsupportedHarnesses: HarnessId[] = ['codex', 'codex-exec', 'cursor', 'acp', 'antigravity', 'native'];

  it.each(supportedHarnesses)('reports %s as supported', (harness) => {
    const result = checkChatSafeSupport(harness);
    expect(result.supported).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it.each(unsupportedHarnesses)('reports %s as unsupported with reason', (harness) => {
    const result = checkChatSafeSupport(harness);
    expect(result.supported).toBe(false);
    expect(result.reason).toContain('does not support chat-safe mode');
  });
});

describe('BotConversationService', () => {
  let tempDir: string;
  let store: BotStore;
  let service: BotConversationService;

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'bot-conv-test-'));
    store = new BotStore(tempDir);
    await store.load();
    service = new BotConversationService({ store, log: () => undefined });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('startConversation', () => {
    it('creates a conversation with chat-safe config', async () => {
      const bot = await store.create({
        name: 'Test Bot',
        role: 'Test role',
        skills: [],
        defaultHarness: 'claude'
      });

      const result = await service.startConversation({
        botId: bot.id,
        projectRoot: '/test/project'
      });

      expect(result.conversation.botId).toBe(bot.id);
      expect(result.conversation.botVersion).toBe(bot.version);
      expect(result.conversation.chatSafe).toBe(true);
      expect(result.conversation.harness).toBe('claude');
      expect(result.conversation.id).toMatch(/^conv-[a-z0-9]+$/);

      expect(result.sessionConfig.chatSafe).toBe(true);
      expect(result.sessionConfig.botId).toBe(bot.id);
      expect(result.sessionConfig.permissionMode).toBe('plan');
    });

    it('uses provided harness and model overrides', async () => {
      const defaultModel = { provider: 'anthropic', model: 'default-model' };
      const overrideModel = { provider: 'pi', model: 'override-model' };
      const bot = await store.create({
        name: 'Test Bot',
        role: 'Test role',
        skills: [],
        defaultHarness: 'claude',
        defaultModel
      });

      const result = await service.startConversation({
        botId: bot.id,
        projectRoot: '/test/project',
        harness: 'pi',
        model: overrideModel
      });

      expect(result.conversation.harness).toBe('pi');
      expect(result.conversation.model).toEqual(overrideModel);
      expect(result.sessionConfig.harness).toBe('pi');
      expect(result.sessionConfig.model).toEqual(overrideModel);
    });

    it('throws for non-existent bot', async () => {
      await expect(
        service.startConversation({
          botId: 'nonexistent',
          projectRoot: '/test/project'
        })
      ).rejects.toThrow('Bot not found');
    });

    it('throws for archived bot', async () => {
      const bot = await store.create({
        name: 'Test Bot',
        role: 'Test role',
        skills: [],
        defaultHarness: 'claude'
      });
      await store.archive(bot.id);

      await expect(
        service.startConversation({
          botId: bot.id,
          projectRoot: '/test/project'
        })
      ).rejects.toThrow('archived bot');
    });

    it('throws for unsupported harness', async () => {
      const bot = await store.create({
        name: 'Test Bot',
        role: 'Test role',
        skills: [],
        defaultHarness: 'codex'
      });

      await expect(
        service.startConversation({
          botId: bot.id,
          projectRoot: '/test/project'
        })
      ).rejects.toThrow('does not support chat-safe mode');
    });
  });

  describe('validateChatSafeConfig', () => {
    it('validates correct chat-safe config', () => {
      const config = createChatSafeSessionConfig({
        botId: 'test-bot',
        harness: 'claude',
        projectRoot: '/test'
      });

      const result = service.validateChatSafeConfig(config);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('reports missing chatSafe flag', () => {
      const result = service.validateChatSafeConfig({
        harness: 'claude',
        projectRoot: '/test',
        permissionMode: 'plan',
        botId: 'test-bot'
      });

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Session config must have chatSafe: true for bot conversations');
    });

    it('reports missing botId', () => {
      const result = service.validateChatSafeConfig({
        harness: 'claude',
        projectRoot: '/test',
        permissionMode: 'plan',
        chatSafe: true
      });

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Session config must have a botId for bot conversations');
    });

    it('reports wrong permission mode', () => {
      const result = service.validateChatSafeConfig({
        harness: 'claude',
        projectRoot: '/test',
        permissionMode: 'auto',
        chatSafe: true,
        botId: 'test-bot'
      });

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Bot conversations must use plan permission mode');
    });

    it('reports unsupported harness', () => {
      const result = service.validateChatSafeConfig({
        harness: 'codex',
        projectRoot: '/test',
        permissionMode: 'plan',
        chatSafe: true,
        botId: 'test-bot'
      });

      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('does not support chat-safe mode'))).toBe(true);
    });

    it('collects multiple errors', () => {
      const result = service.validateChatSafeConfig({
        harness: 'codex',
        projectRoot: '/test',
        permissionMode: 'auto'
      });

      expect(result.valid).toBe(false);
      expect(result.errors.length).toBeGreaterThan(2);
    });
  });

  describe('listConversations', () => {
    it('returns empty array for bot with no conversations', async () => {
      const bot = await store.create({
        name: 'Test Bot',
        role: 'Test role',
        skills: [],
        defaultHarness: 'claude'
      });

      const conversations = await service.listConversations(bot.id);
      expect(conversations).toEqual([]);
    });
  });
});
