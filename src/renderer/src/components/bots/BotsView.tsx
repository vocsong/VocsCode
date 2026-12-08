import { useEffect, useRef, useState } from 'react';
import type { BotCatalog, BotProfileInput, BotSnapshot } from '../../../../shared/bots';
import { BotsFault, invalidateBotsPreview, invokeBot, unwrapBot, useBotsPreview } from '../../bots-preview';
import { useStore } from '../../store';
import { Button, EmptyState, Spinner } from '../ui';
import { BotDetail } from './BotDetail';
import { ManagedSessionView } from './ManagedSessionView';
import { ProfileEditor } from './ProfileEditor';
import { jobStates, type BotTask } from './bot-ui';
import './bots.css';

const blankProfile: BotProfileInput = { name: '', instructions: '', skills: [], harness: null, model: null, hostOverrideId: null };

export function BotsView({ visible }: { visible: boolean }) {
  const [data, setData] = useState<{ snapshot: BotSnapshot; catalog: BotCatalog }>();
  const [screen, setScreen] = useState('list');
  const [openSession, setOpenSession] = useState<{ botId: string; sessionId: string } | null>(null);
  const [visited, setVisited] = useState<string[]>([]);
  const [create, setCreate] = useState<BotProfileInput>();
  const [archived, setArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const alive = useRef(false);
  const pending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const refresh = async () => {
    try {
      const [snapshot, catalog] = await Promise.all([invokeBot('bots:snapshot', undefined), invokeBot('bots:catalog', undefined)]);
      const next = { snapshot: unwrapBot(snapshot), catalog: unwrapBot(catalog) };
      if (alive.current && useBotsPreview.getState().status?.enabled) {
        setData(next);
        setRefreshError('');
      }
    } catch (cause) {
      if (!alive.current || !useBotsPreview.getState().status?.enabled) return;
      invalidateBotsPreview(cause);
      setRefreshError(cause instanceof BotsFault ? cause.message : 'Try refreshing again.');
    }
  };
  const run: BotTask = async (operation, sync = true) => {
    if (!alive.current || pending.current || !useBotsPreview.getState().status?.enabled) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const value = await operation();
      if (sync && alive.current && useBotsPreview.getState().status?.enabled) await refresh();
      if (alive.current && useBotsPreview.getState().status?.enabled) return value;
    } catch (cause) {
      if (!alive.current) return;
      invalidateBotsPreview(cause);
      if (cause instanceof BotsFault && cause.detail.code === 'version_conflict') {
        setError(`${cause.message} Review the latest saved version before retrying. Your draft is unchanged.`);
        await refresh();
      } else if (cause instanceof BotsFault && cause.detail.code === 'follow_up_failed') {
        setError(`Change saved, but a follow-up step failed: ${cause.message} Inspect the current state before retrying.`);
        await refresh();
      } else setError(cause instanceof BotsFault ? cause.message : 'Could not complete the Vocs Bots request. Try again.');
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
    return undefined;
  };
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!visible) return;
    heading.current?.focus({ preventScroll: true });
  }, [visible, screen]);
  useEffect(() => {
    if (visible) void run(refresh, false);
  }, [visible]);

  const open = (id: string) => {
    setOpenSession(null);
    setVisited((ids) => ids.includes(id) ? ids : [...ids, id]);
    setScreen(id);
  };
  const startCreate = async (template: boolean) => {
    setOpenSession(null);
    if (!template && create) { setScreen('create'); return; }
    const profile = template ? await run(async () => unwrapBot(await invokeBot('bots:template', { id: 'review' })).profile, false) : blankProfile;
    if (!profile) return;
    setCreate(profile);
    setScreen('create');
  };
  const profiles = data?.snapshot.profiles.filter((bot) => bot.current.archived === archived) ?? [];
  const activeSessionBot = openSession ? data?.snapshot.profiles.find((bot) => bot.id === openSession.botId) : undefined;
  return <div className="bots-view" hidden={!visible}>
    <header className="bots-header">
      <Button icon="arrowLeft" variant="ghost" onClick={() => {
        if (openSession) setOpenSession(null);
        else if (screen === 'list') useStore.getState().setView('chat');
        else setScreen('list');
      }}>
        {openSession ? `Back to ${activeSessionBot?.current.name ?? 'bot'}` : screen === 'list' ? 'Back to workspace' : 'Back to bots'}
      </Button>
      <div className="bots-header-title">
        <h1 ref={heading} tabIndex={-1}>{screen === 'create' ? 'Create bot' : data?.snapshot.profiles.find(({ id }) => id === screen)?.current.name ?? 'Vocs Bots'}</h1>
        {data && <Button disabled={busy} variant="ghost" icon="refresh" onClick={() => void run(refresh, false)}>{refreshError ? 'Retry refresh' : 'Refresh'}</Button>}
      </div>
      <p className="muted">Desktop preview · Manage private bot profiles. No live bot chat or jobs yet.</p>
    </header>
    {error && <p role="alert">{error}</p>}
    {refreshError && <p role="alert">Could not refresh Vocs Bots. {refreshError}{data && ' Showing the last loaded data.'}</p>}
    {!data && (busy || !refreshError ? <p role="status"><Spinner size={16} /> Loading Vocs Bots…</p>
      : <Button onClick={() => void run(refresh, false)}>Retry loading</Button>)}
    {data && <>
      <section aria-label="Bot profiles" hidden={screen !== 'list' || openSession !== null}>
        <div className="bots-actions">
          <Button variant="primary" disabled={busy} onClick={() => void startCreate(false)}>{create ? 'Continue bot draft' : 'Create bot'}</Button>
          <Button disabled={busy || !!create} onClick={() => void startCreate(true)}>Use Review Bot template</Button>
          <Button aria-pressed={archived} onClick={() => setArchived(!archived)}>Archived bots</Button>
        </div>
        {!profiles.length && <EmptyState icon="puzzle" title={archived ? 'No archived bots' : 'No bots yet'}>A bot is a saved profile, not a running process.</EmptyState>}
        <ul className="bots-list">
          {profiles.map((bot) => {
            const jobs = data.snapshot.jobs.filter(({ botId }) => botId === bot.id);
            const latest = jobs.reduce<(typeof jobs)[number] | undefined>((last, job) => !last || job.updatedAt > last.updatedAt ? job : last, undefined);
            return <li key={bot.id} className="bots-card">
              <Button onClick={() => open(bot.id)}>{bot.current.name}</Button>
              <p className="bots-summary">{bot.current.instructions}</p>
              <p className="muted">Default harness: {bot.current.harness ?? 'Not set'} · {latest ? `Latest job: ${jobStates[latest.state][0]}` : 'No jobs'}</p>
            </li>;
          })}
        </ul>
      </section>
      {create && <section aria-label="New bot profile" hidden={screen !== 'create' || openSession !== null}>
        <ProfileEditor initial={create} catalog={data.catalog} ownerHost={data.snapshot.owner.defaultHostId} busy={busy} onSave={async (profile) => {
          const bot = await run(async () => unwrapBot(await invokeBot('bots:create', profile)));
          if (!bot) return;
          setCreate(undefined);
          setArchived(false);
          setScreen((current) => current === 'create' ? bot.id : current);
          setVisited((ids) => [...ids, bot.id]);
        }} />
        <Button disabled={busy} onClick={() => { setCreate(undefined); setScreen('list'); }}>Discard bot draft</Button>
      </section>}
      {data.snapshot.profiles.filter((bot) => visited.includes(bot.id)).map((bot) => <BotDetail key={bot.id} bot={bot} {...data} busy={busy} run={run}
        selected={screen === bot.id && openSession === null} visible={visible && screen === bot.id && openSession === null}
        onOpenSession={(sessionId) => setOpenSession({ botId: bot.id, sessionId })} />)}
      {openSession && activeSessionBot && <ManagedSessionView bot={activeSessionBot} sessionId={openSession.sessionId} snapshot={data.snapshot}
        hosts={data.catalog.hosts} busy={busy} run={run} refreshSnapshot={refresh} onBack={() => setOpenSession(null)} />}
    </>}
  </div>;
}
