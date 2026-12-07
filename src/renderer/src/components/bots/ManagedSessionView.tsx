import { useEffect, useMemo, useRef, useState } from 'react';
import type { BotBoundJob, BotHost, BotManagedHistory, BotManagedSessionEvent, BotManagedStopResult, BotProfile, BotSnapshot } from '../../../../shared/bots';
import type { SessionEvent } from '../../../../shared/session-types';
import type { TranscriptItem } from '../../../../shared/transcript-types';
import { on } from '../../api';
import { BotsFault, invalidateBotsPreview, invokeBot, unwrapBot, useBotsPreview } from '../../bots-preview';
import { chunkKey } from '../../transcript-window';
import { groupTranscript } from '../transcript/grouping';
import { TranscriptRow } from '../transcript/Groups';
import { TranscriptSessionContext } from '../transcript/shared';
import { askConfirm, Button, Spinner } from '../ui';
import { Binding, isPendingJobState, jobStates, scriptedLabel, type BotTask } from './bot-ui';

const stopStatusText: Record<BotManagedStopResult['status'], string> = {
  cancelled: 'Stopped. The run was cancelled.',
  interrupted: 'Stop was not confirmed. Inspect state before clearing the host hold.',
  requested: 'Stop signal sent to the conversation fixture; cancellation is not confirmed.',
  not_running: 'No active run to stop.'
};

function applyManagedEvent(items: TranscriptItem[], event: SessionEvent): TranscriptItem[] {
  if (event.type === 'item.upsert') {
    const next = [...items];
    const index = next.findIndex((item) => item.id === event.item.id);
    if (index >= 0) next[index] = event.item;
    else next.push(event.item);
    return next;
  }
  if (event.type === 'item.delta') {
    const index = items.findIndex((item) => item.id === event.id);
    if (index < 0) return items;
    const current = items[index];
    if (!current) return items;
    const next = [...items];
    if (current.kind === 'assistant') {
      next[index] = {
        ...current,
        text: event.textDelta ? `${current.text}${event.textDelta}` : current.text,
        thinking: event.thinkingDelta ? `${current.thinking ?? ''}${event.thinkingDelta}` : current.thinking
      };
      return next;
    }
    if (current.kind === 'tool' && event.outputDelta) {
      next[index] = { ...current, output: `${current.output ?? ''}${event.outputDelta}` };
      return next;
    }
  }
  return items;
}

const noopMeasure = () => () => undefined;
const noopExpand = () => undefined;

export function ManagedSessionView({ bot, sessionId, snapshot, hosts, busy, run, refreshSnapshot, onBack }: {
  bot: BotProfile; sessionId: string; snapshot: BotSnapshot; hosts: BotHost[]; busy: boolean; run: BotTask;
  refreshSnapshot: () => Promise<void>; onBack: () => void;
}) {
  const [history, setHistory] = useState<BotManagedHistory | null>(null);
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [historyNote, setHistoryNote] = useState('');
  const [notice, setNotice] = useState('');
  const seqRef = useRef(-1);
  const hydratedRef = useRef(false);
  const bufferedRef = useRef<BotManagedSessionEvent[]>([]);
  const refreshRef = useRef(refreshSnapshot);
  refreshRef.current = refreshSnapshot;

  const job = snapshot.jobs.find((entry): entry is BotBoundJob => entry.sessionId === sessionId);
  const conversation = snapshot.conversations.find((entry) => entry.sessionId === sessionId);
  const binding = job?.binding ?? conversation?.binding ?? null;
  const sessionCtx = useMemo(() => ({ cwd: undefined, canOpenPr: false }), []);
  const chunks = useMemo(() => groupTranscript(items), [items]);

  useEffect(() => {
    let cancelled = false;
    seqRef.current = -1;
    hydratedRef.current = false;
    bufferedRef.current = [];
    setLoading(true);
    setHistory(null);
    setItems([]);
    setHistoryNote('');
    setNotice('');

    const unsubscribe = on('push:botsSessionEvent', (payload) => {
      if (cancelled || !useBotsPreview.getState().status?.enabled) return;
      if (payload.runner !== 'scripted' || payload.envelope.sessionId !== sessionId) return;
      if (!hydratedRef.current) {
        bufferedRef.current.push(payload);
        return;
      }
      const seq = payload.envelope.seq;
      if (seq === undefined || seq <= seqRef.current) return;
      seqRef.current = seq;
      setItems((prev) => applyManagedEvent(prev, payload.envelope.event));
      void refreshRef.current();
    });

    void (async () => {
      try {
        const result = await invokeBot('bots:history', { sessionId });
        if (cancelled) return;
        if (result.ok) {
          let floor = result.value.seq;
          let nextItems = result.value.items;
          for (const queued of bufferedRef.current) {
            const seq = queued.envelope.seq;
            if (seq !== undefined && seq > floor) {
              floor = seq;
              nextItems = applyManagedEvent(nextItems, queued.envelope.event);
            }
          }
          bufferedRef.current = [];
          seqRef.current = floor;
          hydratedRef.current = true;
          setHistory(result.value);
          setItems(nextItems);
        } else if (result.error.code === 'not_found') {
          bufferedRef.current = [];
          hydratedRef.current = true;
          setHistoryNote('No materialized session transcript yet. Status below comes from the durable job record.');
        } else {
          bufferedRef.current = [];
          hydratedRef.current = true;
          invalidateBotsPreview(new BotsFault(result.error));
          setHistoryNote(result.error.message);
        }
      } catch (cause) {
        if (cancelled) return;
        bufferedRef.current = [];
        hydratedRef.current = true;
        invalidateBotsPreview(cause);
        setHistoryNote(cause instanceof BotsFault ? cause.message : 'Could not load managed session history.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId]);

  const pendingJob = Boolean(job && isPendingJobState(job.state));
  useEffect(() => {
    if (!pendingJob) return;
    const timer = window.setInterval(() => { void refreshRef.current(); }, 400);
    return () => window.clearInterval(timer);
  }, [pendingJob, sessionId]);

  const canStop = job ? isPendingJobState(job.state) : Boolean(conversation);

  return <section className="bots-managed-session" aria-label="Managed bot session">
    <div className="bots-actions">
      <Button icon="arrowLeft" variant="ghost" onClick={onBack}>Back to {bot.current.name}</Button>
    </div>
    <div className="bots-card">
      <div className="bots-badges">
        <span className="bots-badge">Vocs Bots</span>
        <span className="bots-badge">{job ? 'Job session' : 'Bot conversation'}</span>
        <span className="bots-badge">{history?.runner === 'scripted' || binding?.runner === 'scripted' ? 'Scripted' : scriptedLabel}</span>
        {job && <span className="bots-badge">{jobStates[job.state][0]}</span>}
        {job?.checkRequired && <span className="bots-badge">Check required</span>}
      </div>
      <h2>{bot.current.name} · {job ? job.brief : 'Conversation'}</h2>
      {job && <p>Project: {job.projectId} · Profile revision {job.botVersion}</p>}
      {job && <p>{jobStates[job.state][1]}{job.stopReason ? ` (${job.stopReason})` : ''}</p>}
      {job?.checkRequired && <p>Check the previous attempt before requesting new work. Its effects may be unknown.</p>}
      {binding && <Binding binding={binding} hosts={hosts} />}
      {job && job.grants.length > 0 && <ul className="bots-list">{job.grants.map((grant) => <li key={grant.id} className="bots-actions">
        <span>{grant.projectId} · {grant.access === 'read' ? 'Read only' : 'Read and write'}{grant.revokedAt !== null ? ' · Revoked' : ''}</span>
        {grant.revokedAt === null && <Button size="sm" disabled={busy} onClick={async () => {
          if (!await askConfirm({
            title: 'Revoke project grant?',
            body: `Revoking ${grant.projectId} cuts access immediately and stops this job if it is still running.`,
            confirmLabel: 'Revoke grant',
            danger: true
          })) return;
          void run(async () => unwrapBot(await invokeBot('bots:revokeGrant', {
            sessionId, grantId: grant.id, expectedVersion: job.grantsVersion
          }))).then((updated) => { if (updated) setNotice('Grant revoked.'); });
        }}>Revoke grant</Button>}
      </li>)}</ul>}
      <div className="bots-actions">
        {canStop && <Button disabled={busy} onClick={() => {
          void run(async () => unwrapBot(await invokeBot('bots:stop', { sessionId }))).then((res) => {
            if (res) setNotice(stopStatusText[res.status]);
          });
        }}>Stop</Button>}
        {job?.checkRequired && <Button disabled={busy} onClick={() => {
          void run(async () => unwrapBot(await invokeBot('bots:clearCheck', { sessionId }))).then((res) => {
            if (res) setNotice('Owner check recorded. Host hold cleared without replaying this job.');
          });
        }}>Clear check</Button>}
      </div>
      {notice && <p role="status">{notice}</p>}
    </div>
    <div className="bots-card" role="log" aria-label="Managed session transcript">
      <p className="muted">Read-only managed session · {scriptedLabel}. Generic session controls are disabled.</p>
      {loading && <p role="status"><Spinner size={16} /> Loading managed session…</p>}
      {!loading && historyNote && <p role="status">{historyNote}</p>}
      {!loading && !historyNote && items.length === 0 && <p className="muted">No transcript items recorded yet.</p>}
      {items.length > 0 && <TranscriptSessionContext.Provider value={sessionCtx}>
        <div className="transcript-inner">
          {chunks.map((chunk) => <TranscriptRow key={chunkKey(chunk)} chunk={chunk} sessionId={sessionId}
            canEdit={false} showThinking={false} onImageExpand={noopExpand} measureRow={noopMeasure} />)}
        </div>
      </TranscriptSessionContext.Provider>}
    </div>
  </section>;
}
