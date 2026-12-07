import { useEffect, useRef, useState } from 'react';
import type { BotBoundJob, BotHost, BotManagedHistory, BotManagedStopResult, BotProfile, BotSnapshot } from '../../../../shared/bots';
import type { SessionEvent } from '../../../../shared/session-types';
import type { TranscriptItem } from '../../../../shared/transcript-types';
import { on } from '../../api';
import { BotsFault, invalidateBotsPreview, invokeBot, unwrapBot, useBotsPreview } from '../../bots-preview';
import { Button, Spinner } from '../ui';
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

function itemLabel(item: TranscriptItem): string {
  switch (item.kind) {
    case 'user': return 'Owner';
    case 'assistant': return 'Assistant';
    case 'info': return item.level === 'error' ? 'Error' : item.level === 'warn' ? 'Warning' : 'Info';
    case 'tool': return `Tool · ${item.name}`;
    case 'approval': return 'Approval';
    case 'plan': return 'Plan';
    case 'turn': return `Turn · ${item.status}`;
  }
}

function itemText(item: TranscriptItem): string {
  switch (item.kind) {
    case 'user':
    case 'assistant':
    case 'info':
      return item.text;
    case 'tool':
      return item.output ?? item.summary ?? item.status;
    case 'approval':
      return item.request.description ?? item.request.title;
    case 'plan':
      return item.entries.map((entry) => `[${entry.status}] ${entry.content}`).join('\n');
    case 'turn':
      return item.error ?? item.status;
  }
}

export function ManagedSessionView({ bot, sessionId, snapshot, hosts, busy, run, onBack }: {
  bot: BotProfile; sessionId: string; snapshot: BotSnapshot; hosts: BotHost[]; busy: boolean; run: BotTask; onBack: () => void;
}) {
  const [history, setHistory] = useState<BotManagedHistory | null>(null);
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [historyNote, setHistoryNote] = useState('');
  const [notice, setNotice] = useState('');
  const seqRef = useRef(-1);

  const job = snapshot.jobs.find((entry): entry is BotBoundJob => entry.sessionId === sessionId);
  const conversation = snapshot.conversations.find((entry) => entry.sessionId === sessionId);
  const binding = job?.binding ?? conversation?.binding ?? null;

  useEffect(() => {
    let cancelled = false;
    seqRef.current = -1;
    setLoading(true);
    setHistory(null);
    setItems([]);
    setHistoryNote('');
    setNotice('');
    void (async () => {
      try {
        const result = await invokeBot('bots:history', { sessionId });
        if (cancelled) return;
        if (result.ok) {
          seqRef.current = result.value.seq;
          setHistory(result.value);
          setItems(result.value.items);
        } else if (result.error.code === 'not_found') {
          setHistoryNote('No materialized session transcript yet. Status below comes from the durable job record.');
        } else {
          invalidateBotsPreview(new BotsFault(result.error));
          setHistoryNote(result.error.message);
        }
      } catch (cause) {
        if (cancelled) return;
        invalidateBotsPreview(cause);
        setHistoryNote(cause instanceof BotsFault ? cause.message : 'Could not load managed session history.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    const unsubscribe = on('push:botsSessionEvent', (payload) => {
      if (cancelled || !useBotsPreview.getState().status?.enabled) return;
      if (payload.runner !== 'scripted' || payload.envelope.sessionId !== sessionId) return;
      const seq = payload.envelope.seq;
      if (seq === undefined || seq <= seqRef.current) return;
      seqRef.current = seq;
      setItems((prev) => applyManagedEvent(prev, payload.envelope.event));
      if (payload.envelope.event.type === 'status') {
        void run(async () => undefined, true);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [sessionId]);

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
      {job && <p>{jobStates[job.state][1]}{job.stopReason ? ` (${job.stopReason})` : ''}</p>}
      {job?.checkRequired && <p>Check the previous attempt before requesting new work. Its effects may be unknown.</p>}
      {binding && <Binding binding={binding} hosts={hosts} />}
      {job && job.grants.length > 0 && <ul className="bots-list">{job.grants.map((grant) => <li key={grant.id} className="bots-actions">
        <span>{grant.projectId} · {grant.access === 'read' ? 'Read only' : 'Read and write'}{grant.revokedAt !== null ? ' · Revoked' : ''}</span>
        {grant.revokedAt === null && <Button size="sm" disabled={busy} onClick={() => {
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
      {items.length > 0 && <ul className="bots-list">{items.map((item) => <li key={item.id} className="bots-card">
        <strong>{itemLabel(item)}</strong>
        <pre>{itemText(item)}</pre>
      </li>)}</ul>}
    </div>
  </section>;
}
