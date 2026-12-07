import { useId, useState } from 'react';
import type { BotCatalog, BotChatResult, BotHost, BotProfile, BotSnapshot } from '../../../../shared/bots';
import { invokeBot, unwrapBot } from '../../bots-preview';
import { askConfirm, Button, Field } from '../ui';
import { Binding, Blocked, isPendingJobState, jobStates, SelectionSummary, SessionLink, type BotTask } from './bot-ui';
import { BotMemory } from './BotMemory';
import { JobComposer } from './JobComposer';
import { ProfileEditor } from './ProfileEditor';

const tabs = ['Conversation', 'Jobs', 'Memory', 'Settings'] as const;
type Tab = (typeof tabs)[number];

export function BotDetail({ bot, catalog, snapshot, busy, run, selected, visible, onOpenSession }: {
  bot: BotProfile; catalog: BotCatalog; snapshot: BotSnapshot; busy: boolean; run: BotTask; selected: boolean; visible: boolean; onOpenSession: (sessionId: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('Conversation');
  const id = useId();
  const version = { botId: bot.id, expectedVersion: bot.current.version };
  const ownerHost = snapshot.owner.defaultHostId;
  const jobs = snapshot.jobs.filter(({ botId }) => botId === bot.id);
  return <section aria-label={`${bot.current.name} details`} hidden={!selected}>
    {bot.current.archived && <p>Archived · New work is disabled. History is retained.</p>}
    <div className="bots-actions" role="tablist" aria-label="Bot details">
      {tabs.map((name, index) => <Button key={name} role="tab" id={`${id}-${name}`} aria-controls={`${id}-${name}-panel`} aria-selected={name === tab}
        tabIndex={name === tab ? 0 : -1} variant={name === tab ? 'subtle' : 'ghost'} onClick={() => setTab(name)} onKeyDown={(e) => {
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : e.key === 'ArrowRight' ? (index + 1) % tabs.length : e.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : -1;
          const target = tabs[next];
          if (!target) return;
          e.preventDefault();
          setTab(target);
          document.getElementById(`${id}-${target}`)?.focus();
        }}>{name}</Button>)}
    </div>
    {tabs.map((name) => <div key={name} role="tabpanel" tabIndex={0} id={`${id}-${name}-panel`} aria-labelledby={`${id}-${name}`} hidden={name !== tab}>
      {name === 'Conversation' && <>
        <Conversation bot={bot} snapshot={snapshot} hosts={catalog.hosts} busy={busy} run={run} onOpenSession={onOpenSession} />
        <JobComposer bot={bot} catalog={catalog} ownerHost={ownerHost} busy={busy} visible={visible && tab === name} run={run} onOpenSession={onOpenSession} />
      </>}
      {name === 'Jobs' && <>
        {!jobs.length && <p>No jobs yet. Job history and receipts will appear here.</p>}
        <ul className="bots-list">{jobs.map((job) => <li className="bots-card" key={job.id}>
          <strong>{jobStates[job.state][0]}{job.checkRequired ? ' · Check required' : ''}</strong>
          <p>{jobStates[job.state][1]}</p>
          {job.checkRequired && <p>Check the previous attempt before requesting new work. Its effects may be unknown.</p>}
          <p className="bots-summary">{job.brief}</p><p>Project: {job.projectId ?? 'None'} · Profile revision {job.botVersion}</p>
          {job.binding && <Binding binding={job.binding} hosts={catalog.hosts} />}
          {job.grants.map((grant) => <p key={grant.id} className="bots-actions">
            <span>{grant.projectId} · {grant.access === 'read' ? 'Read only' : 'Read and write'}{grant.revokedAt !== null ? ' · Revoked' : ''}</span>
            {job.sessionId && grant.revokedAt === null && <Button size="sm" disabled={busy} onClick={async () => {
              if (!await askConfirm({
                title: 'Revoke project grant?',
                body: `Revoking ${grant.projectId} cuts access immediately and stops this job if it is still running.`,
                confirmLabel: 'Revoke grant',
                danger: true
              })) return;
              void run(async () => unwrapBot(await invokeBot('bots:revokeGrant', {
                sessionId: job.sessionId, grantId: grant.id, expectedVersion: job.grantsVersion
              })));
            }}>Revoke</Button>}
          </p>)}
          <div className="bots-actions">
            <SessionLink sessionId={job.sessionId} onOpen={onOpenSession} />
            {job.sessionId && isPendingJobState(job.state) && <Button size="sm" disabled={busy} onClick={() => void run(async () => unwrapBot(await invokeBot('bots:stop', { sessionId: job.sessionId })))}>Stop</Button>}
            {job.sessionId && job.checkRequired && <Button size="sm" disabled={busy} onClick={() => void run(async () => unwrapBot(await invokeBot('bots:clearCheck', { sessionId: job.sessionId })))}>Clear check</Button>}
          </div>
        </li>)}</ul>
        <h2>Receipts</h2>
        {snapshot.receipts.every(({ botId }) => botId !== bot.id) && <p>No receipts yet.</p>}
        <ul className="bots-list">{snapshot.receipts.filter(({ botId }) => botId === bot.id).map((receipt) => <li className="bots-card" key={receipt.actionId}>
          <p>Job {receipt.jobId} · Request {receipt.actionId}</p>
          <p>{receipt.sessionId ? 'A session is associated; the receipt does not confirm execution.' : 'No associated session. This receipt is not a launch.'}</p>
        </li>)}</ul>
      </>}
      {name === 'Memory' && <BotMemory bot={bot} busy={busy} run={run} />}
      {name === 'Settings' && <>
        <ProfileEditor initial={bot.current} saved={bot.current} catalog={catalog} ownerHost={ownerHost} busy={busy}
          onSave={(profile, expectedVersion) => run(async () => unwrapBot(await invokeBot('bots:edit', { botId: bot.id, expectedVersion, profile })))} />
        {!bot.current.archived && <Button disabled={busy} onClick={async () => {
          const activeJobs = jobs.filter(({ state }) => isPendingJobState(state));
          if (!await askConfirm({ title: 'Archive bot?', body: <>
            <p>Archiving prevents new work and retains history. It does not stop any active job.</p>
            {activeJobs.length > 0 && <>
              <p>These jobs must be stopped separately if you want them to end:</p>
              <ul>{activeJobs.map(({ id, state, brief }) => <li key={id} className="bots-summary">
                {jobStates[state][0]} · {brief} · Job {id}
              </li>)}</ul>
            </>}
          </>, confirmLabel: 'Archive bot', danger: true })) return;
          await run(async () => unwrapBot(await invokeBot('bots:archive', version)));
        }}>Archive bot</Button>}
      </>}
    </div>)}
  </section>;
}

function Conversation({ bot, snapshot, hosts, busy, run, onOpenSession }: {
  bot: BotProfile; snapshot: BotSnapshot; hosts: BotHost[]; busy: boolean; run: BotTask; onOpenSession: (sessionId: string) => void;
}) {
  const [text, setText] = useState('');
  const [result, setResult] = useState<BotChatResult>();
  const accepted = result?.status === 'accepted' ? result.conversation : undefined;
  const conversations = snapshot.conversations.filter((c) => c.botId === bot.id && c.id !== accepted?.id);
  const { current } = bot;
  return <form className="bots-form" onSubmit={(e) => {
    e.preventDefault();
    if (!text.trim() || busy || current.archived) return;
    void run(async () => unwrapBot(await invokeBot('bots:chat', { botId: bot.id, expectedVersion: current.version, text }))).then((reply) => {
      if (!reply) return;
      setResult(reply);
      if (reply.status === 'accepted') setText('');
    });
  }}>
    <h2>Conversation</h2>
    <p className="muted">Chat does not start jobs or save preferences.</p>
    <SelectionSummary hosts={hosts} selection={result?.status === 'blocked' ? result.selection : {
      hostSource: current.hostOverrideId ? 'bot' : 'owner', hostId: current.hostOverrideId ?? snapshot.owner.defaultHostId,
      harness: current.harness, model: current.model, billingRoute: 'unknown'
    }} />
    {result?.status === 'blocked' && <Blocked reasons={result.reasons} />}
    {accepted && <div className="bots-card" role="status"><strong>Conversation accepted</strong><Binding binding={accepted.binding} hosts={hosts} /><SessionLink sessionId={accepted.sessionId} onOpen={onOpenSession} /></div>}
    {conversations.map((c) => <div className="bots-card" key={c.id}><Binding binding={c.binding} hosts={hosts} /><SessionLink sessionId={c.sessionId} onOpen={onOpenSession} /></div>)}
    <Field label="Message"><textarea rows={3} maxLength={16000} value={text} readOnly={busy || current.archived} onChange={(e) => { setText(e.target.value); setResult(undefined); }} /></Field>
    <div className="bots-actions"><Button type="submit" disabled={busy || current.archived || !text.trim()}>Send message</Button></div>
  </form>;
}
