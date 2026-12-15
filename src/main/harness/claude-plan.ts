import { truncate } from '../util/async';
import { normalizePlanEntries, normalizePlanStatus, type PlanEntry } from './tool-presentation';

type Change =
  | { kind: 'todos'; entries: PlanEntry[] }
  | { kind: 'create'; id: string; content: string }
  | { kind: 'update'; id: string; content?: string; status?: PlanEntry['status'] | 'deleted' };

function parseChange(call: string, name: string, input: Record<string, unknown>): Change | undefined {
  if (name === 'TodoWrite') return { kind: 'todos', entries: normalizePlanEntries(input.todos) };
  if (name !== 'TaskCreate' && name !== 'TaskUpdate') return;
  const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
  if (name === 'TaskCreate') {
    const text = subject || (typeof input.activeForm === 'string' ? input.activeForm.trim() : '');
    if (text) return { kind: 'create', id: `pending:${call}`, content: truncate(text, 500, '…') };
    return;
  }
  const id = String(input.taskId ?? '').trim();
  if (!id) return;
  const status = typeof input.status === 'string' ? input.status.trim().toLowerCase() : '';
  return { kind: 'update', id, content: subject ? truncate(subject, 500, '…') : undefined,
    status: !status ? undefined : status === 'deleted' ? 'deleted' : normalizePlanStatus(status) };
}

function createdId(output: string): string | undefined {
  if (output.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(output) as { id?: unknown; taskId?: unknown };
      const id = String(parsed.taskId ?? parsed.id ?? '').trim();
      if (id) return id;
    } catch {
      // A truncated JSON subject may mention another task. Keep the provisional key.
      return undefined;
    }
  }
  const match = /task\s*#([a-z0-9_-]+)|task\s+(\d+)/i.exec(output);
  return match?.[1] ?? match?.[2];
}

interface PlanState {
  tasks: Map<string, PlanEntry>;
  todos?: PlanEntry[];
}

function apply(state: PlanState, change: Change): boolean {
  if (change.kind === 'todos') {
    state.todos = change.entries;
    return true;
  }
  const { tasks } = state;
  if (change.kind === 'create') {
    tasks.set(change.id, { content: change.content, status: 'pending' });
  } else if (change.status === 'deleted') {
    if (!tasks.delete(change.id)) return false;
  } else {
    const existing = tasks.get(change.id);
    const content = change.content ?? existing?.content;
    if (!content) return false; // An earlier-session task with no known label.
    tasks.set(change.id, { content, status: change.status ?? existing?.status ?? 'pending' });
  }
  state.todos = undefined;
  return true;
}

/** Results can arrive in any order. Commit only the settled prefix and replay the rest in
 * call order so rejecting a rename, deletion or whole list never undoes a later update. */
export class ClaudePlan {
  private readonly accepted: PlanState = { tasks: new Map() };
  private readonly changes = new Map<string, { change: Change; settled: boolean }>();

  start(call: string, name: string, input: Record<string, unknown>): PlanEntry[] | undefined {
    const change = parseChange(call, name, input);
    if (!change) return;
    this.changes.set(call, { change, settled: false });
    return this.preview(change);
  }

  finish(call: string, output: string, failed: boolean): PlanEntry[] | undefined {
    const pending = this.changes.get(call);
    if (!pending) return;
    if (failed) this.changes.delete(call);
    else {
      pending.settled = true;
      const change = pending.change;
      if (change.kind === 'create') change.id = createdId(output) ?? change.id;
    }
    for (const [id, entry] of this.changes) {
      if (!entry.settled) break;
      apply(this.accepted, entry.change);
      this.changes.delete(id);
    }
    return failed || pending.change.kind === 'create' ? this.preview() : undefined;
  }

  endTurn(aborted: boolean): PlanEntry[] | undefined {
    if (!this.changes.size) return;
    // An interrupted tool batch can omit results. Preserve later successes, but don't
    // leave an unanswered optimistic change on the interrupted turn's card.
    for (const entry of this.changes.values()) if (entry.settled) apply(this.accepted, entry.change);
    this.changes.clear();
    return aborted ? this.preview() : undefined;
  }

  private preview(latest?: Change): PlanEntry[] | undefined {
    const state = { ...this.accepted, tasks: new Map(this.accepted.tasks) };
    for (const { change } of this.changes.values()) {
      if (!apply(state, change) && change === latest) return;
    }
    return state.todos ?? [...state.tasks.values()];
  }
}
