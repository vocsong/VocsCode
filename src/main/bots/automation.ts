/**
 * Stop all automation: one switch of the user's over everything the app starts by itself. It has a file of its own, so
 * that it counts also when the bots or their reviews can't be read. Only the user's window sets it, never a bot.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AutomationStop } from '../../shared/bots';
import type { Logger } from '../log';
import { errorMessage } from '../util/async';
import { writeJson } from '../util/fs';
import { AUTOMATION_FILENAME } from './private-files';

const schema = z.looseObject({ version: z.literal(1), stopped: z.boolean(), at: z.number().int().nonnegative() });

export class Automation {
  private readonly file: string;
  /** Undefined: it goes on, as it does until somebody stops it. */
  private stop?: AutomationStop | undefined;
  /** The stop counts already and could not be saved yet. */
  private unsaved = false;
  private chain: Promise<unknown> = Promise.resolve();
  private retry?: NodeJS.Timeout | undefined;

  constructor(userData: string, private readonly log: Logger, private readonly now: () => number, private readonly retryMs: number) {
    this.file = path.join(userData, AUTOMATION_FILENAME);
    // Before anything can ask: a routine may be due the moment the app starts.
    try {
      const saved = schema.parse(JSON.parse(readFileSync(this.file, 'utf8')));
      if (saved.stopped) this.stop = { at: saved.at };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.log('warn', `automation: the saved switch could not be read: ${errorMessage(error)}`);
      this.stop = { at: now(), problem: 'The app could not read whether you had stopped it, so it stays stopped until you allow it.' };
    }
  }

  get stopped(): boolean { return !!this.stop; }
  view(): AutomationStop | undefined { return this.stop; }

  /** Counts at once, also if it can't be saved. That is tried again by itself. */
  async stopAll(): Promise<void> {
    // Asked for again, it also takes in what the user has started since.
    this.stop = { at: this.now() };
    this.unsaved = true;
    await this.save();
  }

  /** Counts once it is saved. A stop meanwhile wins. */
  async allow(): Promise<void> {
    const was = this.stop;
    if (!was) return;
    const { unsaved } = this;
    this.unsaved = false;
    try { await this.write(false); } catch (error) {
      this.unsaved ||= unsaved;
      throw error;
    }
    if (this.stop === was && !this.unsaved) this.stop = undefined;
  }

  /** One more try for a stop that is not on file yet. */
  async close(): Promise<void> {
    clearTimeout(this.retry);
    await this.chain;
    if (this.unsaved) await this.save();
  }

  private async save(): Promise<void> {
    try {
      await this.write(true);
      this.unsaved = false;
    } catch (error) {
      clearTimeout(this.retry);
      this.retry = setTimeout(() => { if (this.unsaved) void this.save().catch((again: unknown) => this.log('warn', `automation: ${errorMessage(again)}`)); }, this.retryMs);
      this.retry.unref?.();
      throw error;
    }
  }

  private write(stopped: boolean): Promise<void> {
    const run = this.chain.then(() => writeJson(this.file, { version: 1, stopped, at: this.stop?.at ?? this.now() }, { mode: 0o600 }));
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
}
