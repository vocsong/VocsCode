/**
 * Every session of a harness in a project reports the same slash commands, and a copy per session made
 * up most of sessions.json. Each distinct list is kept once in session-commands.json instead, and the
 * index row holds a reference to it.
 *
 * sessions.json stays a plain list of sessions, so an older version still opens it: that version sees
 * no commands for a session until its harness starts and reports them, and nothing else is missing.
 */
import { createHash } from 'node:crypto';
import type { SessionMeta } from '../shared/types';
import type { Logger } from './log';
import { readJson, writeJson } from './util/fs';

type CommandFields = Pick<SessionMeta, 'harnessCommands' | 'harnessCommandList'>;
type StoredSession = SessionMeta & { harnessCommandsRef?: string; harnessCommandListRef?: string };

export class SessionCommandLists {
  private lists = new Map<string, readonly unknown[]>();
  /** Lists are replaced whole, never changed in place, so each array is hashed once. */
  private hashes = new WeakMap<readonly unknown[], string>();
  private unsaved = false;

  constructor(private readonly file: string, private readonly log: Logger) {}

  /** Puts the lists back on rows read from disk, one shared array per distinct list. */
  async restore(rows: StoredSession[]): Promise<SessionMeta[]> {
    const loaded = await readJson<Record<string, unknown>>(this.file, {}, { log: this.log });
    const saved = new Map(Object.entries(loaded && typeof loaded === 'object' ? loaded : {}));
    let missing = 0;
    const list = <T>(row: StoredSession, inline: T[] | undefined, ref: string | undefined): T[] | undefined => {
      // A list on the row itself is from an older version, and newer than any reference beside it.
      if (Array.isArray(inline)) return inline.length ? this.lists.get(this.refOf(row, inline)) as T[] : inline;
      // That version also keeps a reference it does not know when a session changes harness.
      if (!ref?.startsWith(`${row.config?.harness}:`)) return undefined;
      const found = saved.get(ref);
      if (!Array.isArray(found)) {
        missing++;
        return undefined;
      }
      this.lists.set(ref, found);
      return found as T[];
    };
    // Copied, not edited: deleting a property makes an object slow to compare on every push.
    const restored = rows.map((row): SessionMeta => {
      const { harnessCommandsRef, harnessCommandListRef, harnessCommands, harnessCommandList, ...rest } = row;
      const names = list(row, harnessCommands, harnessCommandsRef);
      const commands = list(row, harnessCommandList, harnessCommandListRef);
      return { ...rest, ...(names ? { harnessCommands: names } : {}), ...(commands ? { harnessCommandList: commands } : {}) };
    });
    if (missing) this.log('warn', `${this.file}: ${missing} command list(s) are missing; they return when each session's harness next starts`);
    return restored;
  }

  /** What the index row holds in place of the lists. */
  refs(meta: SessionMeta): CommandFields & Pick<StoredSession, 'harnessCommandsRef' | 'harnessCommandListRef'> {
    const { harnessCommands, harnessCommandList } = meta;
    return {
      // An empty list means "reported none", which is not the same as not knowing.
      ...(harnessCommands?.length ? { harnessCommandsRef: this.refOf(meta, harnessCommands) } : { harnessCommands }),
      ...(harnessCommandList?.length ? { harnessCommandListRef: this.refOf(meta, harnessCommandList) } : { harnessCommandList })
    };
  }

  /** Call before writing rows that came from `refs`, so the index never points at an unsaved list. */
  async save(): Promise<void> {
    if (!this.unsaved) return;
    await writeJson(this.file, undefined, { serialized: JSON.stringify(Object.fromEntries(this.lists)) });
    this.unsaved = false;
  }

  private refOf(meta: SessionMeta, list: readonly unknown[]): string {
    let hash = this.hashes.get(list);
    if (!hash) {
      hash = createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 32);
      this.hashes.set(list, hash);
    }
    const ref = `${meta.config?.harness}:${hash}`;
    if (!this.lists.has(ref)) {
      this.lists.set(ref, list);
      this.unsaved = true;
    }
    return ref;
  }
}
