/**
 * Service for managing bot conversations.
 *
 * Bot conversations use chat-safe sessions: no workspace reads/writes, shell, extensions,
 * or external tools beyond inference and the constrained job proposal interface.
 */
import type {
  BotConversation,
  BotConversationId,
  BotId
} from '../shared/bot-types';
import type { HarnessId, ModelRef } from '../shared/harness-types';
import type { SessionConfig } from '../shared/session-types';
import type { Logger } from './log';
import type { BotStore } from './bot-store';

function generateConversationId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = 'conv-';
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

/**
 * Creates a SessionConfig for a chat-safe bot conversation.
 * This config restricts the session to inference only - no workspace access, shell, or tools.
 */
export function createChatSafeSessionConfig(opts: {
  botId: BotId;
  harness: HarnessId;
  model?: ModelRef;
  projectRoot: string;
}): SessionConfig {
  return {
    harness: opts.harness,
    projectRoot: opts.projectRoot,
    model: opts.model,
    permissionMode: 'plan',
    chatSafe: true,
    botId: opts.botId
  };
}

/**
 * Result of checking whether a harness supports chat-safe mode.
 */
export interface ChatSafeSupport {
  supported: boolean;
  reason?: string;
}

/**
 * Checks whether a harness can run in chat-safe mode.
 * Not all harnesses support the restricted execution profile needed for bot conversations.
 */
export function checkChatSafeSupport(harness: HarnessId): ChatSafeSupport {
  switch (harness) {
    case 'claude':
    case 'pi':
      return { supported: true };
    case 'codex':
    case 'codex-exec':
    case 'cursor':
    case 'acp':
    case 'antigravity':
    case 'native':
      return {
        supported: false,
        reason: `${harness} does not support chat-safe mode for bot conversations`
      };
    default:
      return { supported: false, reason: 'Unknown harness' };
  }
}

export interface BotConversationServiceDeps {
  store: BotStore;
  log: Logger;
}

/**
 * Service for managing bot conversations with chat-safe sessions.
 */
export class BotConversationService {
  private readonly store: BotStore;
  private readonly log: Logger;

  constructor(deps: BotConversationServiceDeps) {
    this.store = deps.store;
    this.log = deps.log;
  }

  /**
   * Creates a new conversation for a bot.
   * Returns the conversation metadata and a session config for creating the actual session.
   */
  async startConversation(opts: {
    botId: BotId;
    projectRoot: string;
    harness?: HarnessId;
    model?: ModelRef;
  }): Promise<{ conversation: BotConversation; sessionConfig: SessionConfig }> {
    const bot = this.store.get(opts.botId);
    if (!bot) {
      throw new Error(`Bot not found: ${opts.botId}`);
    }
    if (bot.archived) {
      throw new Error(`Cannot start conversation with archived bot: ${bot.name}`);
    }

    const harness = opts.harness ?? bot.defaultHarness;
    const model = opts.model ?? bot.defaultModel;

    const support = checkChatSafeSupport(harness);
    if (!support.supported) {
      throw new Error(support.reason ?? 'Harness does not support chat-safe mode');
    }

    const now = Date.now();
    const conversationId = generateConversationId();

    const conversation: BotConversation = {
      id: conversationId,
      botId: opts.botId,
      botVersion: bot.version,
      sessionRef: '', // Will be set when the session is created
      chatSafe: true,
      harness,
      model,
      createdAt: now,
      updatedAt: now
    };

    const sessionConfig = createChatSafeSessionConfig({
      botId: opts.botId,
      harness,
      model,
      projectRoot: opts.projectRoot
    });

    this.log('info', `starting conversation ${conversationId} for bot ${bot.name}`);

    return { conversation, sessionConfig };
  }

  /**
   * Associates a conversation with its created session.
   */
  async bindSession(conversationId: BotConversationId, sessionId: string): Promise<BotConversation> {
    const conversations = await this.store.loadConversations(conversationId.split('-')[1] ?? '');
    const conversation = conversations.find((c) => c.id === conversationId);
    if (!conversation) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }

    conversation.sessionRef = sessionId;
    conversation.updatedAt = Date.now();

    await this.store.saveConversations(conversation.botId, conversations);
    this.log('info', `bound conversation ${conversationId} to session ${sessionId}`);

    return conversation;
  }

  /**
   * Lists conversations for a bot.
   */
  async listConversations(botId: BotId): Promise<BotConversation[]> {
    return this.store.loadConversations(botId);
  }

  /**
   * Gets a specific conversation.
   */
  async getConversation(botId: BotId, conversationId: BotConversationId): Promise<BotConversation | undefined> {
    const conversations = await this.store.loadConversations(botId);
    return conversations.find((c) => c.id === conversationId);
  }

  /**
   * Validates that a session config is chat-safe and appropriate for a bot conversation.
   */
  validateChatSafeConfig(config: SessionConfig): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (!config.chatSafe) {
      errors.push('Session config must have chatSafe: true for bot conversations');
    }

    if (!config.botId) {
      errors.push('Session config must have a botId for bot conversations');
    }

    if (config.permissionMode !== 'plan') {
      errors.push('Bot conversations must use plan permission mode');
    }

    const support = checkChatSafeSupport(config.harness);
    if (!support.supported) {
      errors.push(support.reason ?? 'Harness does not support chat-safe mode');
    }

    return { valid: errors.length === 0, errors };
  }
}
