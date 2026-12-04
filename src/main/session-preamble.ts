import { HARNESS_BY_ID } from '../shared/harness-meta';
import type { SessionMeta, UserInput } from '../shared/types';
import { ALTERNATE_FORK_CONTEXT_FILE, FORK_CONTEXT_FILE, type SessionManagerDeps } from './session-types';
import type { SessionStore } from './store';
import { errorMessage } from './util/async';

/** Keep instructions and the digest on the first message only when the harness needs it. */
export function seedSessionPreamble(meta: SessionMeta, source?: 'fork' | 'import'): void {
  if (source === 'fork') {
    meta.pendingForkContext = undefined;
    meta.pendingForkContextAlternate = undefined;
    meta.pendingKnowledgeDigest = undefined;
  }
  if (source === 'import') meta.pendingForkContext = true;
  if (HARNESS_BY_ID[meta.config.harness].capabilities.systemPrompt) return;
  meta.pendingAppInstructions = true;
  if (meta.knowledgeDigest) meta.pendingKnowledgeDigest = true;
}

export async function writePreambleHandoff(store: Pick<SessionStore, 'writeBlob'>, meta: SessionMeta, context: string): Promise<void> {
  await store.writeBlob(meta.id, FORK_CONTEXT_FILE, context);
  meta.pendingForkContext = true;
}

type PreambleDeps = Pick<SessionManagerDeps, 'appInstructions' | 'knowledgeDigest' | 'log'> & {
  store: Pick<SessionStore, 'get' | 'readBlob' | 'upsert'>;
};

export class SessionPreamble {
  constructor(private readonly deps: PreambleDeps) {}

  async primeKnowledge(meta: SessionMeta): Promise<void> {
    try {
      const digest = (await this.deps.knowledgeDigest?.({
        projectRoot: meta.config.projectRoot, cwd: meta.cwd, branch: meta.worktreeBranch
      }))?.trim();
      if (!digest) return;
      meta.knowledgeDigest = digest;
      seedSessionPreamble(meta);
    } catch (error) {
      this.deps.log('debug', `[${meta.id}] knowledge digest unavailable: ${errorMessage(error)}`);
    }
  }

  /** Prefix only the adapter input; the transcript still shows what the user typed. */
  async prepare(id: string, input: UserInput): Promise<UserInput> {
    const meta = this.deps.store.get(id);
    if (!meta) return input;
    const parts: string[] = [];
    if (meta.pendingAppInstructions) {
      const text = await this.deps.appInstructions?.(meta.config.harness);
      if (text) parts.push(text);
      const sessionInstructions = meta.config.appendSystemPrompt?.trim();
      if (sessionInstructions) parts.push(sessionInstructions);
    }
    if (meta.pendingKnowledgeDigest && meta.knowledgeDigest) parts.push(meta.knowledgeDigest);
    if (meta.pendingForkContext) {
      try {
        const context = await this.deps.store.readBlob(id, meta.pendingForkContextAlternate ? ALTERNATE_FORK_CONTEXT_FILE : FORK_CONTEXT_FILE);
        if (context) parts.push(context);
      } catch {
        // An unreadable handoff does not block the turn.
      }
    }
    return parts.length ? { ...input, text: `${parts.join('\n\n')}\n\n${input.text}` } : input;
  }

  /** Call after an accepted send, or when a dispatched controlled turn settles. */
  async consume(meta: SessionMeta, publishChanged: () => void, source?: 'shared-skill'): Promise<void> {
    if (!meta.pendingForkContext && !meta.pendingKnowledgeDigest && !meta.pendingAppInstructions) return;
    meta.pendingForkContext = undefined;
    meta.pendingForkContextAlternate = undefined;
    meta.pendingKnowledgeDigest = undefined;
    meta.pendingAppInstructions = undefined;
    try {
      await this.deps.store.upsert(meta);
    } catch (error) {
      if (source !== 'shared-skill') throw error;
      // An index write cannot turn an already accepted Shared skill into a refused send.
      this.deps.log('warn', `[${meta.id}] session preamble state could not be saved after Shared skill dispatch`);
    } finally {
      // Publish the live mutation regardless of durability; the accepted send cannot be undone.
      publishChanged();
    }
  }
}
