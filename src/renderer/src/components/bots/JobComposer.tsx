import { useRef, useState } from 'react';
import type { BotCatalog, BotJobDraft, BotJobStartResult, BotPreflight, BotProfile } from '../../../../shared/bots';
import { invokeBot, unwrapBot } from '../../bots-preview';
import { Button, Field } from '../ui';
import { Binding, Blocked, HostField, openAssociatedSession, scriptedLabel, SelectionSummary, SessionLink, type BotTask } from './bot-ui';

type Fields = Pick<BotJobDraft, 'brief' | 'projectId' | 'grants' | 'hostOverrideId'>;
const empty: Fields = { brief: '', projectId: null, grants: [], hostOverrideId: null };

export function JobComposer({ bot, catalog, ownerHost, busy, visible, run, onOpenSession }: {
  bot: BotProfile; catalog: BotCatalog; ownerHost: string; busy: boolean; visible: boolean; run: BotTask; onOpenSession?: (sessionId: string) => void;
}) {
  const [fields, setFields] = useState<Fields>(empty);
  const [preflight, setPreflight] = useState<BotPreflight>();
  const [result, setResult] = useState<BotJobStartResult>();
  const action = useRef<{ version: number; id: string } | undefined>(undefined);
  const scope = useRef({ visible, generation: 0 });
  if (scope.current.visible !== visible) scope.current = { visible, generation: scope.current.generation + 1 };
  const { current, id } = bot;
  const needsRebase = action.current !== undefined && action.current.version !== current.version;
  const revise = (next: Fields) => {
    action.current = undefined;
    setFields(next);
    setPreflight(undefined);
    setResult(undefined);
  };
  const submit = async (start: boolean) => {
    if (needsRebase) return;
    const origin = scope.current;
    const draft = { ...fields, botId: id, expectedVersion: current.version };
    await run(async () => {
      const check = unwrapBot(await invokeBot('bots:preflight', draft));
      setPreflight(check);
      if (!start) return;
      if (action.current?.version !== draft.expectedVersion) action.current = { version: draft.expectedVersion, id: crypto.randomUUID() };
      const reply = unwrapBot(await invokeBot('bots:start', { draft, actionId: action.current.id }));
      return reply;
    }, start).then((reply) => {
      if (!reply) return;
      setResult(reply);
      if (reply.status === 'accepted' && origin.visible && scope.current === origin) {
        if (onOpenSession) onOpenSession(reply.job.sessionId);
        else openAssociatedSession(reply.job.sessionId);
      }
    });
  };
  const check = result?.status === 'blocked' ? result.preflight : preflight;
  const freshCheck = check?.draft.expectedVersion === current.version ? check : undefined;
  const inheritedHost = current.hostOverrideId ?? ownerHost;
  const host = fields.hostOverrideId ?? inheritedHost;
  const available = catalog.capabilities.runners.some((r) => r.hostId === host && r.harness === current.harness && r.model === current.model && r.jobs);
  // A submit button would be activated implicitly by Enter in a project field.
  return <form className="bots-form" onSubmit={(e) => e.preventDefault()}>
    <h2>Start job</h2>
    <p className="muted">Checking a draft does not start work. Only an explicit Start job submits it. No live runner is enabled in this preview.</p>
    {needsRebase && <p role="status">The profile changed. Review its defaults and edit the draft or start a new request before submitting.</p>}
    <fieldset className="bots-fields" disabled={busy || current.archived}>
      <Field label="Job brief"><textarea rows={4} maxLength={16000} value={fields.brief} onChange={(e) => revise({ ...fields, brief: e.target.value })} /></Field>
      <Field label="Project ID" hint="Use a registered project ID, not a folder path."><input aria-label="Project ID" maxLength={128} value={fields.projectId ?? ''} onChange={(e) => revise({ ...fields, projectId: e.target.value || null })} /></Field>
      <fieldset className="bots-fields">
        <legend>Additional project grants</legend>
        <p className="muted">Access requests for this job only. Read is the default; a selection does not grant access.</p>
        {fields.grants.map((grant, index) => <div className="bots-grant" key={index}>
          <Field label={`Grant ${index + 1} project ID`}><input required maxLength={128} value={grant.projectId} onChange={(e) => revise({ ...fields, grants: fields.grants.map((item, i) => i === index ? { ...item, projectId: e.target.value } : item) })} /></Field>
          <Field label={`Grant ${index + 1} access`}><select value={grant.access} onChange={(e) => revise({ ...fields, grants: fields.grants.map((item, i) => i === index ? { ...item, access: e.target.value === 'write' ? 'write' : 'read' } : item) })}>
            <option value="read">Read only</option><option value="write">Read and write</option>
          </select></Field>
          <Button aria-label={`Remove grant ${index + 1}`} onClick={() => revise({ ...fields, grants: fields.grants.filter((_, i) => i !== index) })}>Remove</Button>
        </div>)}
        <div className="bots-actions">
          <Button size="sm" disabled={fields.grants.length >= 32} onClick={() => revise({ ...fields, grants: [...fields.grants, { projectId: '', access: 'read' }] })}>Add grant</Button>
        </div>
      </fieldset>
      <HostField label="Job host" value={fields.hostOverrideId} hosts={catalog.hosts} inheritedId={inheritedHost} inheritedSource={current.hostOverrideId ? 'bot' : 'owner'} overrideSource="job" onChange={(hostOverrideId) => revise({ ...fields, hostOverrideId })} />
      <SelectionSummary hosts={catalog.hosts} selection={freshCheck?.selection ?? { hostId: host, hostSource: fields.hostOverrideId ? 'job' : current.hostOverrideId ? 'bot' : 'owner', harness: current.harness, model: current.model, billingRoute: 'unknown' }} />
      {!available && <p className="muted">The saved harness and model are not available for jobs on this host.</p>}
      <div className="bots-actions">
        <Button disabled={needsRebase} onClick={() => void submit(false)}>Check job</Button>
        <Button variant="primary" disabled={needsRebase} onClick={(e) => {
          if (!busy && !current.archived && e.currentTarget.form?.reportValidity()) void submit(true);
        }}>Start job</Button>
        {action.current && <Button onClick={() => revise({ ...fields })}>New request with these values</Button>}
      </div>
    </fieldset>
    {freshCheck?.status === 'blocked' && <Blocked reasons={freshCheck.reasons} />}
    {freshCheck?.status === 'ready' && <p role="status">Preflight ready. {freshCheck.runner === 'scripted' ? `${scriptedLabel} only. ` : ''}This check does not launch a job.</p>}
    {result?.status === 'blocked' && result.receipt && <p>Blocked receipt recorded. No associated session.</p>}
    {result?.status === 'accepted' && <div className="bots-card" role="status"><strong>Job accepted</strong><Binding binding={result.job.binding} hosts={catalog.hosts} /><SessionLink sessionId={result.job.sessionId} onOpen={onOpenSession} /></div>}
  </form>;
}
