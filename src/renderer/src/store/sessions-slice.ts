/**
 * Sessions, transcripts, streaming delta batching, drafts, and composer history slice.
 */
import { sameHarnessCommands } from '@shared/harness-commands';
import { parseSharedSkillCommand } from '@shared/shared-skills';
import { keptPartStart, TRANSCRIPT_KEEP, TURN_LOOKBACK } from '@shared/transcript-page';
import type { SessionEventEnvelope, SessionMeta, TranscriptItem } from '@shared/types';
import { invoke } from '../api';
import * as panes from '../panes';
import { recordTranscriptDelta } from '../transcript-delta';
import { affectsActiveWorkspace, dropPendingDeltas, dropReads, replayBuffered, replacementFor, sameUsageTotals } from './helpers';
import { COMPOSER_HISTORY_LIMIT, type Getter, type Setter, type State, type StoreRuntime } from './types';

function shallowRecordEqual(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) if (a[k] !== b[k]) return false;
  return true;
}

/**
 * Structural equality for `SessionMeta` across IPC pushes: unchanged sessions keep their exact
 * previous object identity so `React.memo` sidebar rows and selectors skip re-rendering.
 */
function sameSessionMeta(a: SessionMeta, b: SessionMeta): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.title !== b.title ||
    a.titleIsPlaceholder !== b.titleIsPlaceholder ||
    a.titleIsAutomatic !== b.titleIsAutomatic ||
    a.createdAt !== b.createdAt ||
    a.updatedAt !== b.updatedAt ||
    a.cwd !== b.cwd ||
    a.worktreeBranch !== b.worktreeBranch ||
    a.status !== b.status ||
    a.statusDetail !== b.statusDetail ||
    a.statusLabel !== b.statusLabel ||
    a.lastError !== b.lastError ||
    a.archived !== b.archived ||
    a.pinned !== b.pinned ||
    a.pinnedAt !== b.pinnedAt ||
    a.queued !== b.queued ||
    !a.compacting !== !b.compacting ||
    a.compacting?.waiting !== b.compacting?.waiting ||
    a.activeEffort !== b.activeEffort ||
    a.unseenAt !== b.unseenAt ||
    a.unseenFailed !== b.unseenFailed ||
    a.lastViewedAt !== b.lastViewedAt ||
    a.nativeGoal !== b.nativeGoal ||
    a.pendingForkContext !== b.pendingForkContext ||
    a.pendingForkContextAlternate !== b.pendingForkContextAlternate ||
    a.pendingAppInstructions !== b.pendingAppInstructions ||
    a.pendingKnowledgeDigest !== b.pendingKnowledgeDigest ||
    a.knowledgeDigest !== b.knowledgeDigest ||
    a.forkedFrom !== b.forkedFrom
  ) {
    return false;
  }
  if (!sameUsageTotals(a.usage, b.usage)) return false;
  if (a.activeModel?.provider !== b.activeModel?.provider || a.activeModel?.model !== b.activeModel?.model) return false;
  if (a.fastModeStatus?.state !== b.fastModeStatus?.state || a.fastModeStatus?.detail !== b.fastModeStatus?.detail) return false;
  if (
    a.pullRequest?.url !== b.pullRequest?.url ||
    a.pullRequest?.number !== b.pullRequest?.number ||
    a.pullRequest?.head !== b.pullRequest?.head ||
    a.pullRequest?.checks !== b.pullRequest?.checks ||
    a.pullRequest?.merge !== b.pullRequest?.merge
  ) {
    return false;
  }
  if (
    a.config.harness !== b.config.harness ||
    a.config.permissionMode !== b.config.permissionMode ||
    a.config.projectRoot !== b.config.projectRoot ||
    a.config.acpAgent !== b.config.acpAgent ||
    a.config.effort !== b.config.effort ||
    a.config.fastMode !== b.config.fastMode ||
    a.config.maxBudgetUsd !== b.config.maxBudgetUsd ||
    a.config.model?.provider !== b.config.model?.provider ||
    a.config.model?.model !== b.config.model?.model
  ) {
    return false;
  }
  if (a.goal !== b.goal) {
    if (!a.goal || !b.goal) return false;
    if (
      a.goal.objective !== b.goal.objective ||
      a.goal.status !== b.goal.status ||
      a.goal.iterations !== b.goal.iterations ||
      a.goal.maxIterations !== b.goal.maxIterations ||
      a.goal.autoContinue !== b.goal.autoContinue ||
      a.goal.tokenBudget !== b.goal.tokenBudget ||
      a.goal.notes !== b.goal.notes ||
      a.goal.updatedAt !== b.goal.updatedAt
    ) {
      return false;
    }
  }
  if (a.ongoing !== b.ongoing) {
    if (!a.ongoing || !b.ongoing || a.ongoing.length !== b.ongoing.length) return false;
    for (let i = 0; i < a.ongoing.length; i++) {
      const oa = a.ongoing[i];
      const ob = b.ongoing[i];
      if (
        !oa ||
        !ob ||
        oa.id !== ob.id ||
        oa.kind !== ob.kind ||
        oa.label !== ob.label ||
        oa.agent !== ob.agent ||
        oa.runId !== ob.runId ||
        oa.turns !== ob.turns ||
        oa.toolUses !== ob.toolUses ||
        oa.startedAt !== ob.startedAt ||
        oa.canStop !== ob.canStop
      ) {
        return false;
      }
    }
  }
  if (a.harnessCommands !== b.harnessCommands) {
    if (!a.harnessCommands || !b.harnessCommands || a.harnessCommands.length !== b.harnessCommands.length) return false;
    for (let i = 0; i < a.harnessCommands.length; i++) if (a.harnessCommands[i] !== b.harnessCommands[i]) return false;
  }
  if (a.harnessCommandList !== b.harnessCommandList && (!b.harnessCommandList || !sameHarnessCommands(a.harnessCommandList, b.harnessCommandList))) return false;
  if (!shallowRecordEqual(a.harnessRef as Record<string, unknown>, b.harnessRef as Record<string, unknown>)) return false;
  if (a.bot?.botId !== b.bot?.botId || a.bot?.role !== b.bot?.role) return false;
  return true;
}

/** Returns the cached O(1) item-id -> first-index map for `list`, building it once per array lineage. */
function transcriptIndexFor(rt: StoreRuntime, sessionId: string, list: readonly TranscriptItem[]): Map<string, number> {
  const cached = rt.transcriptIndices.get(sessionId);
  if (cached && cached.list === list) return cached.map;
  const map = new Map<string, number>();
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (entry && !map.has(entry.id)) map.set(entry.id, i);
  }
  rt.transcriptIndices.set(sessionId, { list, map });
  return map;
}

/** A line the window wrote for itself (`setLocalInfo`): main has never heard of it. */
const isLocalNote = (item: TranscriptItem): boolean => item.kind === 'info' && item.id.startsWith('local-');

/** An unseen conversation streams on; past this it lets go of its oldest items again. */
const UNSEEN_MAX = 2 * TRANSCRIPT_KEEP + TURN_LOOKBACK;

function without<T>(record: Record<string, T>, id: string): Record<string, T> {
  if (!(id in record)) return record;
  const { [id]: _, ...rest } = record;
  return rest;
}

type SessionsSliceKeys =
  | 'sessions'
  | 'transcripts'
  | 'loaded'
  | 'transcriptErrors'
  | 'transcriptFloors'
  | 'transcriptStarts'
  | 'transcriptEarlier'
  | 'models'
  | 'drafts'
  | 'draftSharedSkills'
  | 'composerHistory'
  | 'archiving'
  | 'changesVersion'
  | 'loadTranscript'
  | 'loadEarlier'
  | 'trimTranscript'
  | 'applyEvent'
  | 'setSessions'
  | 'clearTranscriptLocal'
  | 'replaceTranscript'
  | 'setLocalInfo'
  | 'setDraft'
  | 'pushComposerHistory'
  | 'setArchiving';

export function createSessionsSlice(rt: StoreRuntime, toastError: (error: unknown) => void) {
  return (set: Setter, get: Getter): Pick<State, SessionsSliceKeys> => ({
    sessions: [],
    transcripts: {},
    loaded: {},
    transcriptErrors: {},
    transcriptFloors: {},
    transcriptStarts: {},
    transcriptEarlier: {},
    models: {},
    drafts: {},
    draftSharedSkills: {},
    composerHistory: {},
    archiving: {},
    changesVersion: 0,

    loadTranscript(id, force = false) {
      const pending = rt.transcriptLoads.get(id);
      // A forced read answers for the transcript as it is now, which a read under way may not.
      if (pending && !force) return pending;
      if (!force && get().loaded[id]) return Promise.resolve();
      const generation = rt.storeGeneration;
      // This read replaces the whole list, so an earlier part still on its way has nothing to join.
      rt.transcriptEarlier.delete(id);
      // A read has no floor until it lands; hold its events so the snapshot and the stream can be
      // reconciled by sequence instead of the events landing on an empty list.
      if (!rt.bufferedEvents.has(id)) rt.bufferedEvents.set(id, []);
      // Register before invoking IPC or notifying subscribers, which may request the same load.
      const request = Promise.resolve().then(async () => {
        if (rt.transcriptLoads.get(id) !== request) return;
        // Clear any previous failure so a retry shows the spinner again, not a stale error.
        set((s) => (id in s.transcriptErrors || id in s.transcriptEarlier
          ? { transcriptErrors: without(s.transcriptErrors, id), transcriptEarlier: without(s.transcriptEarlier, id) }
          : s));
        try {
          const page = await invoke('sessions:transcriptPage', { id });
          if (rt.transcriptLoads.get(id) !== request || generation !== rt.storeGeneration) return;
          // The page already contains any streamed text; queued deltas would duplicate it.
          dropPendingDeltas(rt, id);
          rt.transcriptIndices.delete(id);
          set((s) => ({
            transcripts: { ...s.transcripts, [id]: page.items },
            loaded: { ...s.loaded, [id]: true },
            transcriptFloors: page.seq === undefined ? without(s.transcriptFloors, id) : { ...s.transcriptFloors, [id]: page.seq },
            transcriptStarts: { ...s.transcriptStarts, [id]: page.start }
          }));
        } catch (e) {
          if (rt.transcriptLoads.get(id) !== request || generation !== rt.storeGeneration) return;
          // Never throw: the transcript pane stays mounted with a retry instead of loading forever.
          set((s) => ({ transcriptErrors: { ...s.transcriptErrors, [id]: e instanceof Error ? e.message : String(e) } }));
        }
        replayBuffered(rt, get, id);
      }).finally(() => {
        if (rt.transcriptLoads.get(id) === request) rt.transcriptLoads.delete(id);
      });
      rt.transcriptLoads.set(id, request);
      return request;
    },

    loadEarlier(id, limit) {
      const pending = rt.transcriptEarlier.get(id);
      if (pending) return pending;
      const first = get().transcripts[id]?.find((item) => !isLocalNote(item));
      if (!((get().transcriptStarts[id] ?? 0) > 0) || !first || rt.transcriptLoads.has(id)) return Promise.resolve();
      const generation = rt.storeGeneration;
      const current = () => generation === rt.storeGeneration && rt.transcriptEarlier.get(id) === request;
      // The older part brings no floor of its own: events during the read keep counting against the
      // current one, so replay holds them until it returns and then applies them in order.
      rt.bufferedEvents.set(id, []);
      const request = Promise.resolve()
        .then(async () => {
          if (!current()) return;
          let error: string | undefined;
          try {
            const page = await invoke('sessions:transcriptPage', { id, before: first.id, end: get().transcriptStarts[id], ...(limit ? { limit } : {}) });
            if (!current()) return;
            const known = new Set(get().transcripts[id]?.map((item) => item.id));
            const older = page.items.filter((item) => !known.has(item.id));
            // Until now these items were unknown here, so what happened to them up to this page is
            // only in the page. Applying it again would double a tool's output.
            const added = new Set(older.map((item) => item.id));
            const inPage = ({ event, seq }: SessionEventEnvelope) =>
              seq !== undefined && page.seq !== undefined && seq <= page.seq && added.has(event.type === 'item.delta' ? event.id : event.type === 'item.upsert' ? event.item.id : '');
            for (const itemId of added) dropPendingDeltas(rt, id, itemId);
            rt.bufferedEvents.set(id, (rt.bufferedEvents.get(id) ?? []).filter((env) => !inPage(env)));
            rt.transcriptIndices.delete(id);
            set((s) => ({
              transcripts: { ...s.transcripts, [id]: [...older, ...(s.transcripts[id] ?? [])] },
              transcriptStarts: { ...s.transcriptStarts, [id]: page.start }
            }));
          } catch (e) {
            if (!current()) return;
            error = e instanceof Error ? e.message : String(e);
          }
          // Say so last: a view that wants more asks for it right there, and that read starts its own buffer.
          rt.transcriptEarlier.delete(id);
          replayBuffered(rt, get, id);
          set((s) => ({ transcriptEarlier: error === undefined ? without(s.transcriptEarlier, id) : { ...s.transcriptEarlier, [id]: { error } } }));
        })
        .finally(() => {
          if (rt.transcriptEarlier.get(id) === request) rt.transcriptEarlier.delete(id);
        });
      rt.transcriptEarlier.set(id, request);
      set((s) => ({ transcriptEarlier: { ...s.transcriptEarlier, [id]: {} } }));
      return request;
    },

    trimTranscript(id) {
      // An earlier part on its way was for a reader who has left. A first load still has to land.
      if (rt.transcriptEarlier.delete(id)) replayBuffered(rt, get, id);
      set((s) => {
        const transcriptEarlier = id in s.transcriptEarlier ? { transcriptEarlier: without(s.transcriptEarlier, id) } : {};
        const list = s.transcripts[id];
        const cut = list ? keptPartStart(list) : 0;
        if (!list || cut <= 0) return transcriptEarlier;
        rt.transcriptIndices.delete(id);
        const start = s.transcriptStarts[id];
        return {
          ...transcriptEarlier,
          transcripts: { ...s.transcripts, [id]: list.slice(cut) },
          ...(start === undefined ? {} : { transcriptStarts: { ...s.transcriptStarts, [id]: start + cut } })
        };
      });
    },

    applyEvent(env) {
      const { event, sessionId } = env;
      // A page in flight has no floor yet: hold the event until the page lands, then replay past it.
      const buffered = rt.bufferedEvents.get(sessionId);
      if (buffered) {
        buffered.push(env);
        return;
      }
      // A loaded part comes with a floor; anything at or below it is already in the list.
      const floor = get().transcriptFloors[sessionId];
      if (floor !== undefined && env.seq !== undefined && env.seq <= floor) return;
      if (event.type === 'item.delta') {
        rt.pendingDeltas.push(env);
        if (!rt.flushScheduled) {
          rt.flushScheduled = true;
          requestAnimationFrame(() => {
            rt.flushScheduled = false;
            const batch = rt.pendingDeltas.splice(0);
            if (!batch.length) return;
            set((s) => {
              const touched = new Map<
                string,
                { prev: TranscriptItem[]; list: TranscriptItem[]; indices: Map<string, number>; cloned: Set<number>; minChanged: number }
              >();
              for (const d of batch) {
                const ev = d.event;
                if (ev.type !== 'item.delta') continue;
                let session = touched.get(d.sessionId);
                if (!session) {
                  const list = s.transcripts[d.sessionId] ?? [];
                  const indices = transcriptIndexFor(rt, d.sessionId, list);
                  session = { prev: list, list, indices, cloned: new Set(), minChanged: list.length };
                  touched.set(d.sessionId, session);
                }
                const idx = session.indices.get(ev.id);
                if (idx === undefined) continue;
                const current = session.list[idx];
                if (!current) continue;
                // A saturated tool or empty/irrelevant delta must not clone the transcript or wake subscribers.
                const changes =
                  current.kind === 'assistant'
                    ? !!(ev.textDelta || ev.thinkingDelta)
                    : current.kind === 'tool' && !!ev.outputDelta && (current.output?.length ?? 0) < 30_000;
                if (!changes) continue;
                if (!session.cloned.size) session.list = [...session.list];
                if (!session.cloned.has(idx)) {
                  session.list[idx] = { ...current };
                  session.cloned.add(idx);
                  if (idx < session.minChanged) session.minChanged = idx;
                }
                const item = session.list[idx];
                if (!item) continue;
                if (item.kind === 'assistant') {
                  if (ev.textDelta) item.text += ev.textDelta;
                  if (ev.thinkingDelta) item.thinking = (item.thinking ?? '') + ev.thinkingDelta;
                } else if (item.kind === 'tool' && ev.outputDelta) {
                  // Cap accumulated tool output so unbounded streamed deltas cannot balloon memory.
                  const cur = item.output ?? '';
                  if (cur.length < 30_000) {
                    const next = cur + ev.outputDelta;
                    item.output = next.length > 30_000 ? `${next.slice(0, 30_000)}\n[output truncated]` : next;
                  }
                }
              }
              let transcripts: State['transcripts'] | undefined;
              for (const [sid, session] of touched) {
                if (!session.cloned.size) continue;
                transcripts ??= { ...s.transcripts };
                transcripts[sid] = session.list;
                // Positions and IDs are unchanged: carry the O(1) index map forward to the new array.
                rt.transcriptIndices.set(sid, { list: session.list, map: session.indices });
                recordTranscriptDelta(session.list, session.prev, session.minChanged);
              }
              return transcripts ? { transcripts } : s;
            });
          });
        }
        return;
      }
      switch (event.type) {
        case 'approval.resolved': {
          set((s) => {
            const list = s.transcripts[sessionId];
            if (!list) return {};
            const indices = transcriptIndexFor(rt, sessionId, list);
            const idx = indices.get(event.requestId);
            if (idx === undefined) return {};
            const cur = list[idx];
            if (!cur || cur.kind !== 'approval') return {};
            if (cur.decision) return {};
            const next = [...list];
            next[idx] = { ...cur, decision: event.decision, decidedAt: Date.now() };
            rt.transcriptIndices.set(sessionId, { list: next, map: indices });
            recordTranscriptDelta(next, list, idx);
            return { transcripts: { ...s.transcripts, [sessionId]: next } };
          });
          break;
        }
        case 'item.upsert': {
          // The upsert carries the item's full state; drop deltas still waiting in the batch for it.
          dropPendingDeltas(rt, sessionId, event.item.id);
          set((s) => {
            const prev = s.transcripts[sessionId] ?? [];
            const indices = transcriptIndexFor(rt, sessionId, prev);
            const idx = indices.get(event.item.id);
            const bump = event.item.kind === 'tool' && event.item.status !== 'running' && affectsActiveWorkspace(s, sessionId) ? s.changesVersion + 1 : s.changesVersion;
            // An item older than the loaded part changed. It is no new message, and comes as it is now with its part.
            if (idx === undefined && env.update && (s.transcriptStarts[sessionId] ?? 0) > 0) return { changesVersion: bump };
            const list = [...prev];
            let minChanged: number;
            if (idx !== undefined) {
              list[idx] = event.item;
              minChanged = idx;
            } else {
              minChanged = list.length;
              list.push(event.item);
              indices.set(event.item.id, minChanged);
            }
            rt.transcriptIndices.set(sessionId, { list, map: indices });
            recordTranscriptDelta(list, prev, minChanged);
            return { transcripts: { ...s.transcripts, [sessionId]: list }, changesVersion: bump };
          });
          if ((get().transcripts[sessionId]?.length ?? 0) > UNSEEN_MAX && !panes.paneShowing(get().layout, sessionId)) get().trimTranscript(sessionId);
          break;
        }
        case 'usage':
          // Usage is also sent as a session event so the active panel can update without waiting for
          // a full sessionsChanged snapshot. The main process still publishes that snapshot for the
          // sidebar and non-renderer clients; ignore an identical value to avoid a duplicate render.
          set((s) => {
            const current = s.sessions.find((session) => session.id === sessionId);
            if (!current || sameUsageTotals(current.usage, event.totals)) return {};
            return { sessions: s.sessions.map((session) => session.id === sessionId ? { ...session, usage: event.totals } : session) };
          });
          break;
        case 'models':
          set((s) => ({ models: { ...s.models, [sessionId]: event.models } }));
          break;
        case 'error':
          get().toast(event.message, 'error');
          break;
        case 'status':
          if (event.status === 'idle') set((s) => affectsActiveWorkspace(s, sessionId) ? { changesVersion: s.changesVersion + 1 } : s);
          break;
        default:
          break;
      }
    },

    setSessions(incoming, survivingIds) {
      // A create reply can select a session whose insertion push was lost. Its ID
      // still appears in the full order, so keep its pane, loads and draft alive.
      const ids = new Set<string>(survivingIds);
      if (!survivingIds) for (const x of incoming) ids.add(x.id);
      for (const id of rt.transcriptLoads.keys()) {
        if (!ids.has(id)) {
          rt.transcriptLoads.delete(id);
          dropPendingDeltas(rt, id);
        }
      }
      for (const id of rt.transcriptEarlier.keys()) if (!ids.has(id)) rt.transcriptEarlier.delete(id);
      for (const id of rt.bufferedEvents.keys()) if (!ids.has(id)) rt.bufferedEvents.delete(id);
      for (const id of rt.transcriptIndices.keys()) {
        if (!ids.has(id)) rt.transcriptIndices.delete(id);
      }
      let replacement: SessionMeta | undefined;
      let departedTitle: string | undefined;
      let departedArchived = false;
      /** A pane left waiting for a pick after its neighbour closed, filled the way a lone pane would be. */
      let refilled: string | undefined;
      set((s) => {
        const prevById = new Map<string, SessionMeta>();
        for (const x of s.sessions) prevById.set(x.id, x);
        // Preserve object identity for unchanged sessions so React.memo sidebar rows skip re-rendering.
        let anySessionChanged = incoming.length !== s.sessions.length;
        const sessions: SessionMeta[] = [];
        const nextById = new Map<string, SessionMeta>();
        const harnessChanged = new Set<string>();
        for (let i = 0; i < incoming.length; i++) {
          const cand = incoming[i];
          if (!cand) continue;
          const prev = prevById.get(cand.id);
          const resolved = prev && sameSessionMeta(prev, cand) ? prev : cand;
          sessions.push(resolved);
          nextById.set(resolved.id, resolved);
          if (resolved !== s.sessions[i]) anySessionChanged = true;
          if (prev && (prev.config.harness !== cand.config.harness || prev.config.acpAgent !== cand.config.acpAgent) && cand.id in s.models) {
            harnessChanged.add(cand.id);
          }
        }
        const finalSessions = anySessionChanged ? sessions : s.sessions;
        const removed = new Set<string>();
        for (const id of Object.keys(s.transcripts)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.loaded)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.transcriptErrors)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.transcriptFloors)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.transcriptStarts)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.transcriptEarlier)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.activeTerminal)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.models)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.drafts)) if (!ids.has(id)) removed.add(id);
        for (const id of Object.keys(s.composerHistory)) if (!ids.has(id)) removed.add(id);
        const activeId = s.activeId;
        // Only a deletion or a transition to archived closes a pane. An unrelated
        // push must not throw away a selection made in the Archived view, nor the place of one
        // that is archived for a successor.
        const departed = (id: string) => !ids.has(id) || (!rt.succeeding.has(id) && !prevById.get(id)?.archived && !!nextById.get(id)?.archived);
        const activeRemoved = !!activeId && departed(activeId);
        if (activeRemoved && activeId) {
          departedTitle = prevById.get(activeId)?.title ?? activeId;
          departedArchived = !!nextById.get(activeId)?.archived;
          replacement = replacementFor(s.sessions, finalSessions, activeId);
        }
        // Any pane whose session left closes; the last pane takes the replacement instead.
        let layout = panes.withoutSessions(s.layout, departed, activeRemoved ? replacement?.id ?? null : null);
        if (layout.panes.length < s.layout.panes.length) {
          // A pane closed and its neighbour took over. A neighbour still waiting for a pick gets the
          // sidebar's replacement, exactly as a lone pane would, rather than leaving an empty screen.
          const next = panes.activePane(layout).sessionId;
          if (next) {
            if (activeRemoved) replacement = nextById.get(next);
          } else {
            const gone = s.layout.panes.find((p) => p.sessionId && departed(p.sessionId))!.sessionId!;
            const pick = replacement ?? replacementFor(s.sessions, finalSessions, gone);
            if (pick && !panes.paneShowing(layout, pick.id)) {
              layout = panes.openSession(layout, pick.id);
              if (!activeRemoved) refilled = pick.id;
            }
          }
        }
        const activeAfter = layout === s.layout ? s.activeId : panes.activePane(layout).sessionId;
        if (removed.size === 0 && harnessChanged.size === 0 && !activeRemoved && layout === s.layout) {
          return finalSessions === s.sessions ? s : { sessions: finalSessions };
        }
        const transcripts = { ...s.transcripts };
        const loaded = { ...s.loaded };
        const transcriptErrors = { ...s.transcriptErrors };
        const transcriptFloors = { ...s.transcriptFloors };
        const transcriptStarts = { ...s.transcriptStarts };
        const transcriptEarlier = { ...s.transcriptEarlier };
        const activeTerminal = { ...s.activeTerminal };
        const models = { ...s.models };
        const drafts = { ...s.drafts };
        const draftSharedSkills = { ...s.draftSharedSkills };
        const composerHistory = { ...s.composerHistory };
        for (const id of removed) {
          delete transcripts[id];
          delete loaded[id];
          delete transcriptErrors[id];
          delete transcriptFloors[id];
          delete transcriptStarts[id];
          delete transcriptEarlier[id];
          delete activeTerminal[id];
          delete models[id];
          delete drafts[id];
          delete draftSharedSkills[id];
          delete composerHistory[id];
        }
        for (const id of harnessChanged) delete models[id];
        return {
          sessions: finalSessions,
          transcripts,
          loaded,
          transcriptErrors,
          transcriptFloors,
          transcriptStarts,
          transcriptEarlier,
          activeTerminal,
          models,
          drafts,
          draftSharedSkills,
          composerHistory,
          layout,
          activeId: activeAfter
        };
      });
      if (departedTitle) {
        const what = departedArchived ? 'archived' : 'removed';
        if (replacement) {
          get().toast(`Session "${departedTitle}" was ${what}; switched to "${replacement.title}".`, 'info');
          // This is reconciliation from the main process, not user navigation: loading directly
          // avoids adding a duplicate entry to the back/forward stack.
          void get().loadTranscript(replacement.id).catch((error) => get().toast(error instanceof Error ? error.message : String(error), 'error'));
        } else {
          get().toast(`Session "${departedTitle}" was ${what}; no active sessions remain.`, 'info');
        }
      }
      if (refilled) void get().loadTranscript(refilled).catch(toastError);
    },

    clearTranscriptLocal(id) {
      dropReads(rt, id);
      rt.transcriptIndices.delete(id);
      set((s) => ({
        transcripts: { ...s.transcripts, [id]: [] },
        // A cleared transcript starts a new window: the old floor must not hide the new events.
        transcriptFloors: without(s.transcriptFloors, id),
        transcriptStarts: { ...s.transcriptStarts, [id]: 0 },
        transcriptEarlier: without(s.transcriptEarlier, id)
      }));
      // What was said between the clear and this line is in the transcript, not in the empty list.
      return get().loadTranscript(id, true);
    },

    replaceTranscript(id, items) {
      dropReads(rt, id);
      rt.transcriptIndices.delete(id);
      set((s) => ({
        transcripts: { ...s.transcripts, [id]: items },
        loaded: { ...s.loaded, [id]: true },
        transcriptFloors: without(s.transcriptFloors, id),
        transcriptStarts: { ...s.transcriptStarts, [id]: 0 },
        transcriptEarlier: without(s.transcriptEarlier, id)
      }));
    },

    setLocalInfo(sessionId, id, text, opts) {
      set((s) => {
        const list = s.transcripts[sessionId] ?? [];
        const indices = transcriptIndexFor(rt, sessionId, list);
        const idx = indices.get(id);
        if (text === null) {
          if (idx === undefined) return {};
          rt.transcriptIndices.delete(sessionId);
          return { transcripts: { ...s.transcripts, [sessionId]: list.filter((i) => i.id !== id) } };
        }
        const existing = idx !== undefined ? list[idx] : undefined;
        const item: TranscriptItem = {
          id,
          kind: 'info',
          ts: existing ? existing.ts : Date.now(),
          level: opts?.level ?? 'info',
          text,
          pending: opts?.pending
        };
        const next = [...list];
        let minChanged: number;
        if (idx !== undefined) {
          next[idx] = item;
          minChanged = idx;
        } else {
          minChanged = next.length;
          next.push(item);
          indices.set(id, minChanged);
        }
        rt.transcriptIndices.set(sessionId, { list: next, map: indices });
        recordTranscriptDelta(next, list, minChanged);
        return { transcripts: { ...s.transcripts, [sessionId]: next } };
      });
    },

    setDraft(sessionId, text, skill) {
      set((s) => {
        const previous = s.draftSharedSkills[sessionId];
        const selected = skill ?? previous;
        const next = selected && parseSharedSkillCommand(text)?.name === selected.name ? selected : undefined;
        const draft = s.drafts[sessionId] === text ? {} : { drafts: { ...s.drafts, [sessionId]: text } };
        if (previous === next) return draft;
        const draftSharedSkills = { ...s.draftSharedSkills };
        if (next) draftSharedSkills[sessionId] = next;
        else delete draftSharedSkills[sessionId];
        return { ...draft, draftSharedSkills };
      });
    },

    pushComposerHistory(sessionId, text) {
      set((s) => {
        const current = s.composerHistory[sessionId] ?? [];
        // Newest first, and re-sending an earlier prompt moves it back to the front instead of duplicating it.
        const next = [text, ...current.filter((entry) => entry !== text)].slice(0, COMPOSER_HISTORY_LIMIT);
        return { composerHistory: { ...s.composerHistory, [sessionId]: next } };
      });
    },

    setArchiving(id, on) {
      set((s) => {
        if (on === !!s.archiving[id]) return {};
        const next = { ...s.archiving };
        if (on) next[id] = true;
        else delete next[id];
        return { archiving: next };
      });
    }
  });
}
