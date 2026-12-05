/**
 * Persistence for bot profiles, conversations, and jobs.
 * Layout under userData:
 *   bots.json                          -> BotProfile[]
 *   bots/<id>/conversations.json       -> BotConversation[]
 *   bots/<id>/jobs.json                -> BotJob[]
 *   bots/<id>/preferences.json         -> Bot personal preferences
 */
import path from 'node:path';
import type { BotConversation, BotJob, BotProfile, EvidenceEvent } from '../shared/bot-types';
import { REVIEW_BOT_TEMPLATE } from '../shared/bot-types';
import type { Logger } from './log';
import { ensureDir, readJson, writeJson } from './util/fs';

const BOT_ID_RE = /^[A-Za-z0-9_-]+$/;

function isValidBotId(id: unknown): id is string {
  return typeof id === 'string' && BOT_ID_RE.test(id);
}

function assertValidBotId(id: string): void {
  if (!isValidBotId(id)) throw new Error('Invalid bot ID');
}

function generateBotId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 12; i++) {
    id += chars[Math.floor(Math.random() * chars.length)];
  }
  return id;
}

export class BotStore {
  private readonly root: string;
  private readonly indexFile: string;
  private bots: BotProfile[] = [];
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly log: Logger;

  constructor(userData: string, log: Logger = () => undefined) {
    this.root = path.join(userData, 'bots');
    this.indexFile = path.join(userData, 'bots.json');
    this.log = log;
  }

  async load(): Promise<BotProfile[]> {
    await ensureDir(this.root);
    const loaded = await readJson<BotProfile[]>(this.indexFile, [], { log: this.log });
    if (!Array.isArray(loaded)) {
      this.log('warn', `${this.indexFile} is not a bot list; starting with no bots`);
    }
    this.bots = Array.isArray(loaded)
      ? loaded.filter((b): b is BotProfile => !!b && typeof b === 'object' && isValidBotId(b.id))
      : [];
    const dropped = Array.isArray(loaded) ? loaded.length - this.bots.length : 0;
    if (dropped) {
      this.log('warn', `${this.indexFile}: dropped ${dropped} malformed bot entr${dropped === 1 ? 'y' : 'ies'}`);
    }
    this.log('info', `loaded ${this.bots.length} bot(s)`);
    return this.bots;
  }

  list(): BotProfile[] {
    return this.bots;
  }

  listActive(): BotProfile[] {
    return this.bots.filter((b) => !b.archived);
  }

  listArchived(): BotProfile[] {
    return this.bots.filter((b) => b.archived);
  }

  get(id: string): BotProfile | undefined {
    return this.bots.find((b) => b.id === id);
  }

  botDir(id: string): string {
    assertValidBotId(id);
    return path.join(this.root, id);
  }

  private async flushIndex(): Promise<void> {
    const run = this.writeQueue.then(async () => {
      await writeJson(this.indexFile, this.bots);
    });
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    );
    await run;
  }

  async create(profile: Omit<BotProfile, 'id' | 'version' | 'createdAt' | 'updatedAt'>): Promise<BotProfile> {
    const now = Date.now();
    const bot: BotProfile = {
      ...profile,
      id: generateBotId(),
      version: 1,
      createdAt: now,
      updatedAt: now
    };
    assertValidBotId(bot.id);
    await ensureDir(this.botDir(bot.id));
    this.bots.unshift(bot);
    await this.flushIndex();
    this.log('info', `created bot ${bot.id} (${bot.name})`);
    return bot;
  }

  async createFromTemplate(templateId: string): Promise<BotProfile> {
    if (templateId !== REVIEW_BOT_TEMPLATE.id) {
      throw new Error(`Unknown template: ${templateId}`);
    }
    const template = REVIEW_BOT_TEMPLATE;
    return this.create({
      name: template.name,
      role: template.role,
      skills: (template.suggestedSkills ?? []).map((name) => ({ name, version: 'latest' })),
      defaultHarness: template.suggestedHarness
    });
  }

  async update(id: string, patch: Partial<Omit<BotProfile, 'id' | 'version' | 'createdAt'>>): Promise<BotProfile> {
    const bot = this.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    if (bot.archived && !patch.archived) {
      throw new Error('Cannot edit an archived bot. Unarchive it first.');
    }
    const updated: BotProfile = {
      ...bot,
      ...patch,
      version: bot.version + 1,
      updatedAt: Date.now()
    };
    const idx = this.bots.findIndex((b) => b.id === id);
    this.bots[idx] = updated;
    await this.flushIndex();
    this.log('info', `updated bot ${id} to version ${updated.version}`);
    return updated;
  }

  async archive(id: string): Promise<BotProfile> {
    const bot = this.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    if (bot.archived) return bot;
    return this.update(id, { archived: true, archivedAt: Date.now() });
  }

  async unarchive(id: string): Promise<BotProfile> {
    const bot = this.get(id);
    if (!bot) throw new Error(`Bot not found: ${id}`);
    if (!bot.archived) return bot;
    const updated: BotProfile = {
      ...bot,
      archived: undefined,
      archivedAt: undefined,
      version: bot.version + 1,
      updatedAt: Date.now()
    };
    const idx = this.bots.findIndex((b) => b.id === id);
    this.bots[idx] = updated;
    await this.flushIndex();
    return updated;
  }

  async loadConversations(botId: string): Promise<BotConversation[]> {
    assertValidBotId(botId);
    const file = path.join(this.botDir(botId), 'conversations.json');
    return readJson<BotConversation[]>(file, [], { log: this.log });
  }

  async saveConversations(botId: string, conversations: BotConversation[]): Promise<void> {
    assertValidBotId(botId);
    await ensureDir(this.botDir(botId));
    const file = path.join(this.botDir(botId), 'conversations.json');
    await writeJson(file, conversations);
  }

  async loadJobs(botId: string): Promise<BotJob[]> {
    assertValidBotId(botId);
    const file = path.join(this.botDir(botId), 'jobs.json');
    return readJson<BotJob[]>(file, [], { log: this.log });
  }

  async saveJobs(botId: string, jobs: BotJob[]): Promise<void> {
    assertValidBotId(botId);
    await ensureDir(this.botDir(botId));
    const file = path.join(this.botDir(botId), 'jobs.json');
    await writeJson(file, jobs);
  }

  async loadPreferences(botId: string): Promise<Record<string, unknown>> {
    assertValidBotId(botId);
    const file = path.join(this.botDir(botId), 'preferences.json');
    return readJson<Record<string, unknown>>(file, {}, { log: this.log });
  }

  async savePreferences(botId: string, preferences: Record<string, unknown>): Promise<void> {
    assertValidBotId(botId);
    await ensureDir(this.botDir(botId));
    const file = path.join(this.botDir(botId), 'preferences.json');
    await writeJson(file, preferences);
  }

  async loadAuditEvents(botId: string, jobId: string): Promise<EvidenceEvent[]> {
    assertValidBotId(botId);
    const file = path.join(this.botDir(botId), 'jobs', jobId, 'audit.json');
    return readJson<EvidenceEvent[]>(file, []);
  }

  async appendAuditEvent(botId: string, jobId: string, event: EvidenceEvent): Promise<void> {
    assertValidBotId(botId);
    const dir = path.join(this.botDir(botId), 'jobs', jobId);
    await ensureDir(dir);
    const file = path.join(dir, 'audit.json');
    const events = await this.loadAuditEvents(botId, jobId);
    events.push(event);
    await writeJson(file, events);
  }
}
