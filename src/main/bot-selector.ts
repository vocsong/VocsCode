/**
 * Bot selector service: manages which bot is currently selected for conversation.
 *
 * The selector is part of the explicit proposal flow - before any job can run,
 * the owner must select a bot and confirm the proposed work.
 */
import type { BotId, BotProfile, JobProposal, JobProposalValidation, RepoAccessLevel } from '../shared/bot-types';
import type { HarnessId, ModelRef } from '../shared/harness-types';
import type { Logger } from './log';
import type { BotStore } from './bot-store';
import { checkChatSafeSupport } from './bot-conversation';

function generateProposalId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = 'prop-';
  for (let i = 0; i < 8; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

export interface BotSelectorState {
  /** Currently selected bot ID, or undefined if none selected. */
  selectedBotId?: BotId;
  /** Active proposals pending owner confirmation. */
  pendingProposals: JobProposal[];
}

export interface BotSelectorServiceDeps {
  store: BotStore;
  log: Logger;
}

/**
 * Service for selecting bots and managing job proposals.
 *
 * Key invariants:
 * - Only one bot can be selected at a time
 * - Proposals never start jobs without explicit owner confirmation
 * - Archived bots cannot be selected or propose jobs
 */
export class BotSelectorService {
  private readonly store: BotStore;
  private readonly log: Logger;
  private state: BotSelectorState = { pendingProposals: [] };

  constructor(deps: BotSelectorServiceDeps) {
    this.store = deps.store;
    this.log = deps.log;
  }

  /**
   * Gets the current selector state.
   */
  getState(): Readonly<BotSelectorState> {
    return this.state;
  }

  /**
   * Gets the currently selected bot, if any.
   */
  getSelectedBot(): BotProfile | undefined {
    if (!this.state.selectedBotId) return undefined;
    return this.store.get(this.state.selectedBotId);
  }

  /**
   * Selects a bot for conversation.
   * Returns the selected bot or throws if the bot doesn't exist or is archived.
   */
  selectBot(botId: BotId): BotProfile {
    const bot = this.store.get(botId);
    if (!bot) {
      throw new Error(`Bot not found: ${botId}`);
    }
    if (bot.archived) {
      throw new Error(`Cannot select archived bot: ${bot.name}`);
    }

    const support = checkChatSafeSupport(bot.defaultHarness);
    if (!support.supported) {
      throw new Error(`Bot's default harness (${bot.defaultHarness}) does not support chat-safe mode`);
    }

    this.state.selectedBotId = botId;
    this.log('info', `selected bot: ${bot.name} (${botId})`);
    return bot;
  }

  /**
   * Clears the bot selection.
   */
  clearSelection(): void {
    if (this.state.selectedBotId) {
      this.log('info', `cleared bot selection: ${this.state.selectedBotId}`);
    }
    this.state.selectedBotId = undefined;
  }

  /**
   * Lists available bots for selection (non-archived only).
   */
  listSelectableBots(): BotProfile[] {
    return this.store.listActive().filter((bot) => {
      const support = checkChatSafeSupport(bot.defaultHarness);
      return support.supported;
    });
  }

  /**
   * Creates a job proposal. This is explicitly NOT starting a job.
   * The proposal must be confirmed by the owner before any work begins.
   *
   * Text returned by a model is not authorization - this enforces that
   * brainstorming cannot accidentally start jobs.
   */
  createProposal(opts: {
    botId: BotId;
    conversationId: string;
    brief: string;
    projectId: string;
    requestedGrants?: Array<{ projectId: string; access: RepoAccessLevel; reason: string }>;
    harness?: HarnessId;
    model?: ModelRef;
    unresolvedItems?: string[];
  }): JobProposal {
    const bot = this.store.get(opts.botId);
    if (!bot) {
      throw new Error(`Bot not found: ${opts.botId}`);
    }
    if (bot.archived) {
      throw new Error(`Archived bot cannot propose jobs: ${bot.name}`);
    }

    const proposal: JobProposal = {
      id: generateProposalId(),
      botId: opts.botId,
      botVersion: bot.version,
      conversationId: opts.conversationId,
      brief: opts.brief,
      projectId: opts.projectId,
      requestedGrants: opts.requestedGrants ?? [
        { projectId: opts.projectId, access: 'read', reason: 'Primary project access' }
      ],
      harness: opts.harness,
      model: opts.model,
      unresolvedItems: opts.unresolvedItems,
      status: 'pending',
      proposedAt: Date.now()
    };

    this.state.pendingProposals.push(proposal);
    this.log('info', `created job proposal ${proposal.id} for bot ${bot.name}: ${opts.brief}`);

    return proposal;
  }

  /**
   * Gets a pending proposal by ID.
   */
  getProposal(proposalId: string): JobProposal | undefined {
    return this.state.pendingProposals.find((p) => p.id === proposalId);
  }

  /**
   * Lists all pending proposals for a bot.
   */
  listPendingProposals(botId?: BotId): JobProposal[] {
    const proposals = this.state.pendingProposals.filter((p) => p.status === 'pending');
    if (botId) {
      return proposals.filter((p) => p.botId === botId);
    }
    return proposals;
  }

  /**
   * Validates a proposal before it can be confirmed.
   * This checks that all required information is present and valid.
   */
  validateProposal(proposalId: string): JobProposalValidation {
    const proposal = this.getProposal(proposalId);
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!proposal) {
      return { valid: false, errors: ['Proposal not found'], warnings: [] };
    }

    if (proposal.status !== 'pending') {
      errors.push(`Proposal is ${proposal.status}, not pending`);
    }

    const bot = this.store.get(proposal.botId);
    if (!bot) {
      errors.push('Bot no longer exists');
    } else if (bot.archived) {
      errors.push('Bot has been archived');
    } else if (bot.version !== proposal.botVersion) {
      warnings.push(`Bot profile has been updated since proposal (v${proposal.botVersion} → v${bot.version})`);
    }

    if (!proposal.brief.trim()) {
      errors.push('Job brief is required');
    }

    if (!proposal.projectId) {
      errors.push('Project ID is required');
    }

    if (proposal.requestedGrants.length === 0) {
      errors.push('At least one repository grant is required');
    }

    if (proposal.unresolvedItems?.length) {
      errors.push(`Unresolved items require owner input: ${proposal.unresolvedItems.join(', ')}`);
    }

    const harness = proposal.harness ?? bot?.defaultHarness;
    if (harness) {
      const support = checkChatSafeSupport(harness);
      if (!support.supported) {
        warnings.push(`Selected harness (${harness}) may not support all required restrictions`);
      }
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  /**
   * Confirms a proposal, allowing it to become a job.
   * This is the explicit owner action that authorizes work to begin.
   *
   * Returns the confirmed proposal. The actual job creation happens in S2.
   */
  confirmProposal(proposalId: string): JobProposal {
    const proposal = this.getProposal(proposalId);
    if (!proposal) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }

    const validation = this.validateProposal(proposalId);
    if (!validation.valid) {
      throw new Error(`Cannot confirm invalid proposal: ${validation.errors.join('; ')}`);
    }

    proposal.status = 'confirmed';
    proposal.resolvedAt = Date.now();
    this.log('info', `confirmed proposal ${proposalId}`);

    return proposal;
  }

  /**
   * Rejects a proposal, preventing it from becoming a job.
   */
  rejectProposal(proposalId: string, reason?: string): JobProposal {
    const proposal = this.getProposal(proposalId);
    if (!proposal) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }

    if (proposal.status !== 'pending') {
      throw new Error(`Cannot reject proposal in ${proposal.status} state`);
    }

    proposal.status = 'rejected';
    proposal.resolvedAt = Date.now();
    this.log('info', `rejected proposal ${proposalId}${reason ? `: ${reason}` : ''}`);

    return proposal;
  }

  /**
   * Expires old pending proposals (default: 1 hour).
   */
  expireOldProposals(maxAgeMs: number = 60 * 60 * 1000): number {
    const now = Date.now();
    let expired = 0;

    for (const proposal of this.state.pendingProposals) {
      if (proposal.status === 'pending' && now - proposal.proposedAt > maxAgeMs) {
        proposal.status = 'expired';
        proposal.resolvedAt = now;
        expired++;
      }
    }

    if (expired) {
      this.log('info', `expired ${expired} old proposal(s)`);
    }

    return expired;
  }

  /**
   * Cleans up resolved proposals older than the given age.
   */
  cleanupResolvedProposals(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
    const now = Date.now();
    const before = this.state.pendingProposals.length;

    this.state.pendingProposals = this.state.pendingProposals.filter((p) => {
      if (p.status === 'pending') return true;
      return p.resolvedAt && now - p.resolvedAt < maxAgeMs;
    });

    const removed = before - this.state.pendingProposals.length;
    if (removed) {
      this.log('info', `cleaned up ${removed} resolved proposal(s)`);
    }

    return removed;
  }
}
